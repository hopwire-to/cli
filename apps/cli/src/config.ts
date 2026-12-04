import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parseDocument } from 'yaml'
import {
    INSPECTOR_DEFAULT_PORT,
    HOPWIRE_YAML_FILE,
    HOPWIRE_YAML_VERSION,
    isBasicCredentials,
    isPublicKeyHex,
    isReservableSubdomain,
} from '@hopwire/protocol'
import { HopwireError } from './errors.js'
import { defaultLogName } from './log-follow.js'
import { printable } from './output.js'
import { SIGNED_PROVIDERS, isVariableName, type SignedProvider } from './signature.js'
import { parseControlPlaneUrl, parseEdgeUrl, parseLocalTarget } from './urls.js'

/**
 * hopwire.yaml, the project config of `hopwire up`: parsing and validation. A file that is not exactly what the
 * format allows is refused with one sentence that names the offending field by its path; nothing is guessed and
 * nothing is started.
 */

export interface ServiceConfig {
    name: string
    /** Origin of the local service, an http URL on a loopback host */
    local: URL
    /** Serve the service under a public URL through the edge */
    public: boolean
    /** The subdomain to serve; null takes a random one. Only used when the service is public */
    subdomain: string | null
    /** `user:password` the edge asks of every public request; null without auth.basic. Never printed */
    basicAuth: string | null
    /**
     * logs: log files whose new entries are shown next to the traffic (phase 15). `path` as the file has it,
     * relative to the folder of hopwire.yaml unless absolute; `name` unique within the service
     */
    logs: Array<{ path: string; name: string }>
    /**
     * webhooks: the signing secret of a provider, by the name of the environment variable that holds it; the
     * signatures of its requests are checked and shown next to them. The secret itself is never in the file
     */
    webhooks: Array<{ provider: SignedProvider; variable: string }>
}

export interface HopwireConfig {
    /** Loopback port of the inspector; 0 picks a free one */
    inspectorPort: number
    /** Origin of the edge; always set when a service is public */
    edgeUrl: URL | null
    /** Origin of the control plane; without it public services use the dev token */
    controlPlaneUrl: URL | null
    /** Announce the traffic log and accept `hopwire connect` */
    share: boolean
    /** The only public keys (hex, lower case) that may connect and watch; null allows every key */
    allow: string[] | null
    /** Only machines of the members of the user's organisation may connect and watch (Team plan, needs an account) */
    team: boolean
    /** p2p.allowAgents: mark every exchange for teammates' coding agents (decision 140); needs p2p.share */
    allowAgents: boolean
    /** p2p.relay: teammates without a direct connection come in through the relay of the edge (phase 12); turns on p2p.team */
    relay: boolean
    /** agent in the file: the agent socket for hopwire mcp; null when the file leaves it to the default (on) */
    agent: boolean | null
    /** capture.websocket: record the messages of WebSockets (phase 11, decision 135); default true */
    captureWebSocket: boolean
    /** capture.logRequestId: forwarded requests carry X-Hopwire-Exchange-Id (decision 144); default false */
    logRequestId: boolean
    /** p2p.shareLogs: the entries of the services' log files go to teammates who watch (decision 144); needs p2p.share */
    shareLogs: boolean
    /** In the order of the file */
    services: ServiceConfig[]
}

/** A hopwire.yaml that cannot be used. `path` is the offending field, null when the file as a whole is at fault. */
export class ConfigError extends HopwireError {
    constructor(
        readonly file: string,
        readonly path: string | null,
        problem: string
    ) {
        super(path === null ? `${file} ${problem}` : `${file}: ${path} ${problem}`)
    }
}

/** A field as segments: keys of mappings, and numbers for positions in a list. */
type Path = ReadonlyArray<string | number>

/** What a check found: the path of the field, and the rest of the sentence. */
class Problem {
    constructor(
        readonly path: Path | null,
        readonly problem: string
    ) {}
}

const ROOT_KEYS = ['version', 'inspector', 'agent', 'capture', 'edge', 'controlPlane', 'p2p', 'services'] as const
const SERVICE_KEYS = ['local', 'public', 'subdomain', 'auth', 'logs', 'webhooks'] as const

const LOCAL_RULE =
    'must be an http URL on this machine without a path, for example http://127.0.0.1:3000; Hopwire only forwards to loopback addresses.'
const SUBDOMAIN_RULE =
    'must be 3 to 63 lowercase letters, digits or hyphens, must not start or end with a hyphen, must not start with t- and must not be a reserved name such as www or api.'

/**
 * Reads and validates a config file. `named` is true when the user chose the path with --config; `shown` is how
 * the sentences name the file (the path itself unless the caller has a shorter one).
 */
export async function loadConfig(file: string, named: boolean, shown: string = file): Promise<HopwireConfig> {
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'UNKNOWN'
        if (code === 'ENOENT') {
            throw new HopwireError(
                named
                    ? `The config file ${shown} does not exist; check the path given to --config.`
                    : `There is no ${HOPWIRE_YAML_FILE} in this directory; create one with hopwire init, or name a file with --config <path>.`
            )
        }
        throw new HopwireError(`The config file ${shown} cannot be read (${code}); check that it is a readable file.`)
    }
    return parseConfig(text, shown)
}

/**
 * Validates the text of a hopwire.yaml. Throws a ConfigError that names the offending field. `env` resolves a
 * `${NAME}` password of auth.basic (open 46); null checks the file only and leaves the reference as it stands, for a
 * text that is about to be written rather than run.
 */
export function parseConfig(
    text: string,
    file: string = HOPWIRE_YAML_FILE,
    env: NodeJS.ProcessEnv | null = process.env
): HopwireConfig {
    // logLevel: the parser warns on stderr about a key that is a list or a mapping and quotes it; such a key is
    // refused below, in the one sentence of this module
    const document = parseDocument(text, { prettyErrors: true, uniqueKeys: true, logLevel: 'error' })
    const [syntaxError] = document.errors
    if (syntaxError !== undefined) {
        throw new ConfigError(
            file,
            null,
            `is not valid YAML: ${describeSyntaxError(syntaxError.message)}; correct the file and start again.`
        )
    }

    let value: unknown
    let ordered: unknown
    try {
        value = document.toJS()
        // The same once more with mappings as Maps, which keep the keys as YAML has them and in the order of the file
        ordered = document.toJS({ mapAsMap: true })
    } catch {
        // Thrown while the document is resolved; its message names the alias, which is text from the file
        throw new ConfigError(
            file,
            null,
            'is not valid YAML: an alias (*name) has no anchor, or aliases are nested too deep; correct the file and start again.'
        )
    }

    let config: HopwireConfig
    try {
        config = validate(value, ordered)
    } catch (error) {
        if (error instanceof Problem) {
            throw new ConfigError(file, error.path === null ? null : formatPath(error.path), error.problem)
        }
        throw error
    }
    return env === null
        ? config
        : { ...config, services: config.services.map((service) => withPassword(service, env, file)) }
}

/** A password of auth.basic taken from the environment: exactly one reference, nothing around it. */
const PASSWORD_REFERENCE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/

/** The user and the variable of `user:${NAME}`; null for a password written as text. */
export function basicAuthReference(basicAuth: string): { user: string; variable: string } | null {
    const colon = basicAuth.indexOf(':')
    const match = PASSWORD_REFERENCE.exec(basicAuth.slice(colon + 1))
    return colon > 0 && match?.[1] !== undefined ? { user: basicAuth.slice(0, colon), variable: match[1] } : null
}

/** The variable the Settings tab and hopwire init name for the password of a service: HOPWIRE_BASIC_AUTH_<NAME>. */
export function basicAuthVariable(service: string): string {
    return `HOPWIRE_BASIC_AUTH_${service.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
}

/** A service with the password of its auth.basic read from the environment, when the file names a variable. */
function withPassword(service: ServiceConfig, env: NodeJS.ProcessEnv, file: string): ServiceConfig {
    const reference = service.basicAuth === null ? null : basicAuthReference(service.basicAuth)
    if (reference === null) {
        return service
    }
    const field = formatPath(['services', service.name, 'auth', 'basic'])
    const password = env[reference.variable]
    if (password === undefined || password === '') {
        throw new ConfigError(
            file,
            field,
            `takes its password from the environment variable ${reference.variable}, which is not set or empty; set it, then start again.`
        )
    }
    const basicAuth = `${reference.user}:${password}`
    if (!isBasicCredentials(basicAuth)) {
        // The value is a credential: the sentence never repeats it
        throw new ConfigError(
            file,
            field,
            `takes its password from the environment variable ${reference.variable}, whose value has a control character or makes user:password longer than 512 bytes.`
        )
    }
    return { ...service, basicAuth }
}

/**
 * What is wrong and where, from the message of the YAML parser: `<what> at line 4, column 9:` followed by lines that
 * quote the file. Only the kind of problem and the position are kept: a quoted line, or a name the parser repeats
 * after a colon, may be part of a password.
 */
function describeSyntaxError(message: string): string {
    const firstLine = message.split('\n')[0] ?? ''
    const match = /^(.*?)( at line \d+, column \d+):?$/.exec(firstLine)
    const what = (match?.[1] ?? firstLine).split(': ')[0] ?? ''
    return printable(`${what === '' ? 'syntax error' : what}${match?.[2] ?? ''}`)
}

/** `value` is the file as plain objects, `ordered` the same with every mapping as a Map. */
function validate(value: unknown, ordered: unknown): HopwireConfig {
    if (value === null || value === undefined) {
        throw new Problem(null, `is empty; it needs "version: ${HOPWIRE_YAML_VERSION}" and at least one service.`)
    }
    const root = mapping(value, [], ROOT_KEYS, 'the file')

    if (root.version === undefined) {
        throw new Problem(['version'], `is missing; add "version: ${HOPWIRE_YAML_VERSION}" to the file.`)
    }
    if (root.version !== HOPWIRE_YAML_VERSION) {
        throw new Problem(
            ['version'],
            `must be ${HOPWIRE_YAML_VERSION}, the only version of the format this tunnel reads.`
        )
    }

    let inspectorPort = INSPECTOR_DEFAULT_PORT
    if (root.inspector !== undefined) {
        const inspector = mapping(root.inspector, ['inspector'], ['port'], 'inspector')
        if (inspector.port !== undefined) {
            const { port } = inspector
            if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
                throw new Problem(
                    ['inspector', 'port'],
                    'must be a port number between 0 and 65535 (0 picks a free one).'
                )
            }
            inspectorPort = port
        }
    }

    let edgeUrl: URL | null = null
    if (root.edge !== undefined) {
        const edge = mapping(root.edge, ['edge'], ['url'], 'edge')
        if (edge.url !== undefined) {
            const parsed = typeof edge.url === 'string' ? parseEdgeUrl(edge.url) : 'malformed'
            if (parsed === 'malformed') {
                throw new Problem(
                    ['edge', 'url'],
                    'must be a ws:// or wss:// URL without a path, for example wss://edge.hwr.sh or ws://127.0.0.1:8787 for a local edge.'
                )
            }
            if (parsed === 'insecure') {
                throw new Problem(
                    ['edge', 'url'],
                    'must use wss:// unless the edge runs on this machine; over ws:// the token would travel unencrypted.'
                )
            }
            edgeUrl = parsed
        }
    }

    let controlPlaneUrl: URL | null = null
    if (root.controlPlane !== undefined) {
        const controlPlane = mapping(root.controlPlane, ['controlPlane'], ['url'], 'controlPlane')
        if (controlPlane.url !== undefined) {
            const parsed = typeof controlPlane.url === 'string' ? parseControlPlaneUrl(controlPlane.url) : 'malformed'
            if (parsed === 'malformed') {
                throw new Problem(
                    ['controlPlane', 'url'],
                    'must be an http:// or https:// URL without a path, for example https://hopwire.to.'
                )
            }
            if (parsed === 'insecure') {
                throw new Problem(
                    ['controlPlane', 'url'],
                    'must use https:// unless the control plane runs on this machine; over http:// the API token would travel unencrypted.'
                )
            }
            controlPlaneUrl = parsed
        }
    }

    let share = false
    let allow: string[] | null = null
    let team = false
    let allowAgents = false
    let relay = false
    let shareLogs = false
    if (root.p2p !== undefined) {
        const p2p = mapping(root.p2p, ['p2p'], ['share', 'allow', 'team', 'allowAgents', 'relay', 'shareLogs'], 'p2p')
        share = boolean(p2p.share, ['p2p', 'share'])
        shareLogs = boolean(p2p.shareLogs, ['p2p', 'shareLogs'])
        if (shareLogs && !share) {
            throw new Problem(
                ['p2p', 'shareLogs'],
                'needs p2p.share: true; it lets teammates who watch the shared log see the entries of the log files.'
            )
        }
        team = boolean(p2p.team, ['p2p', 'team'])
        allowAgents = boolean(p2p.allowAgents, ['p2p', 'allowAgents'])
        relay = boolean(p2p.relay, ['p2p', 'relay'])
        if (relay && !share) {
            throw new Problem(
                ['p2p', 'relay'],
                'only works together with p2p.share: true; it lets teammates without a direct connection reach the shared services and the shared log.'
            )
        }
        if (relay && p2p.allow !== undefined) {
            throw new Problem(
                ['p2p', 'allow'],
                'cannot be combined with p2p.relay: the relay of the edge (Team plan) only pairs machines of one organisation, so p2p.relay shares with your team; remove p2p.allow.'
            )
        }
        // The relay only pairs machines of one organisation, so p2p.relay turns on p2p.team
        team = team || relay
        if (allowAgents && !share) {
            throw new Problem(
                ['p2p', 'allowAgents'],
                'needs p2p.share: true; it lets the coding agents of teammates who watch the shared log read it.'
            )
        }
        if (team && !share) {
            throw new Problem(
                ['p2p', 'team'],
                'only works together with p2p.share: true; it decides who the shared services and the shared log are for.'
            )
        }
        if (team && p2p.allow !== undefined) {
            throw new Problem(
                ['p2p', 'allow'],
                'cannot be combined with p2p.team: the team is the list then; remove one of the two.'
            )
        }
        if (p2p.allow !== undefined) {
            if (!Array.isArray(p2p.allow)) {
                throw new Problem(['p2p', 'allow'], 'must be a list of public keys, as "hopwire id" prints them.')
            }
            if (p2p.allow.length === 0) {
                throw new Problem(
                    ['p2p', 'allow'],
                    'must list at least one public key; remove the key to let every teammate with the keys in.'
                )
            }
            allow = (p2p.allow as unknown[]).map((key, index) => {
                if (typeof key !== 'string' || !isPublicKeyHex(key)) {
                    throw new Problem(
                        ['p2p', 'allow', index],
                        'must be a public key: 64 hexadecimal characters, as "hopwire id" prints them.'
                    )
                }
                return key.toLowerCase()
            })
        }
    }

    if (root.services === undefined) {
        throw new Problem(['services'], 'is missing; add at least one service with its local URL.')
    }
    if (!isMapping(root.services)) {
        throw new Problem(['services'], 'must be a mapping of service names to their settings.')
    }
    const settings = new Map(Object.entries(root.services))
    const services = serviceNames(ordered).map((name) => validateService(name, settings.get(name)))
    if (services.length === 0) {
        throw new Problem(['services'], 'must name at least one service with its local URL.')
    }

    const subdomains = new Map<string, string>()
    for (const service of services) {
        if (service.public && service.subdomain !== null) {
            const other = subdomains.get(service.subdomain)
            if (other !== undefined) {
                throw new Problem(
                    ['services', service.name, 'subdomain'],
                    `is also the subdomain of the service ${printable(other)}; a subdomain serves one service, so give each its own.`
                )
            }
            subdomains.set(service.subdomain, service.name)
        }
    }

    if (edgeUrl === null && services.some((service) => service.public)) {
        throw new Problem(
            ['edge', 'url'],
            'is missing, and a service is public; add the URL of the edge, for example ws://127.0.0.1:8787 for a local edge.'
        )
    }

    if (shareLogs && services.every((service) => service.logs.length === 0)) {
        throw new Problem(
            ['p2p', 'shareLogs'],
            'needs a service with logs; name the log files to share under services.<name>.logs.'
        )
    }

    const agent = root.agent === undefined ? null : boolean(root.agent, ['agent'])
    let captureWebSocket = true
    let logRequestId = false
    if (root.capture !== undefined) {
        const capture = mapping(root.capture, ['capture'], ['websocket', 'logRequestId'], 'capture')
        if (capture.websocket !== undefined) {
            captureWebSocket = boolean(capture.websocket, ['capture', 'websocket'])
        }
        logRequestId = boolean(capture.logRequestId, ['capture', 'logRequestId'])
    }

    return {
        inspectorPort,
        edgeUrl,
        controlPlaneUrl,
        share,
        allow,
        team,
        allowAgents,
        relay,
        agent,
        captureWebSocket,
        logRequestId,
        shareLogs,
        services,
    }
}

/**
 * The names of the services in the order of the file. The plain object cannot say: JavaScript lists keys that look
 * like whole numbers first (`8080:` before `web:`), and `1` and "1", two keys for YAML, are one property of it, so
 * the first of the two services would be dropped without a word. A name is the text of its key.
 */
function serviceNames(ordered: unknown): string[] {
    const services: unknown = ordered instanceof Map ? ordered.get('services') : undefined
    if (!(services instanceof Map)) {
        throw new Problem(['services'], 'must be a mapping of service names to their settings.')
    }
    const names: string[] = []
    for (const key of services.keys() as IterableIterator<unknown>) {
        if (typeof key === 'object' && key !== null) {
            throw new Problem(
                ['services'],
                'has a key that is a list or a mapping; name each service with one plain word or number.'
            )
        }
        const name = key === null ? '' : String(key)
        if (names.includes(name)) {
            throw new Problem(
                ['services', name],
                'is given twice; a number and the same number in quotes are one service name, so give each service its own.'
            )
        }
        names.push(name)
    }
    return names
}

/**
 * A name a service can have, in hopwire.yaml and as --name: 1 to 255 bytes (the limit of the connect preface, where a
 * teammate asks for a service by its name) without control characters.
 */
export function isServiceName(name: string): boolean {
    return name !== '' && Buffer.byteLength(name) <= 255 && printable(name) === name
}

function validateService(name: string, value: unknown): ServiceConfig {
    const path: Path = ['services', name]
    if (!isServiceName(name)) {
        throw new Problem(path, 'is not a usable service name; use 1 to 255 bytes without control characters.')
    }
    const service = mapping(value, path, SERVICE_KEYS, 'a service')

    if (service.local === undefined) {
        throw new Problem([...path, 'local'], `is missing; it ${LOCAL_RULE}`)
    }
    const local = typeof service.local === 'string' ? parseLocalTarget(service.local) : null
    if (local === null) {
        throw new Problem([...path, 'local'], LOCAL_RULE)
    }

    let subdomain: string | null = null
    if (service.subdomain !== undefined) {
        if (typeof service.subdomain !== 'string' || !isReservableSubdomain(service.subdomain)) {
            throw new Problem([...path, 'subdomain'], SUBDOMAIN_RULE)
        }
        subdomain = service.subdomain
    }

    let basicAuth: string | null = null
    if (service.auth !== undefined) {
        const auth = mapping(service.auth, [...path, 'auth'], ['basic'], 'auth')
        if (auth.basic !== undefined) {
            // The value is a credential: the sentence never repeats it
            if (typeof auth.basic !== 'string' || !isBasicCredentials(auth.basic)) {
                throw new Problem(
                    [...path, 'auth', 'basic'],
                    'must be user:password with a user that contains no colon, a password, no control characters and at most 512 bytes.'
                )
            }
            const password = auth.basic.slice(auth.basic.indexOf(':') + 1)
            if (password.includes('${') && basicAuthReference(auth.basic) === null) {
                throw new Problem(
                    [...path, 'auth', 'basic'],
                    'takes a password from the environment only as user:${NAME}, one variable of capital letters, digits and underscores and nothing around it.'
                )
            }
            basicAuth = auth.basic
        }
    }

    return {
        name,
        local,
        public: boolean(service.public, [...path, 'public']),
        subdomain,
        basicAuth,
        logs: validateLogs(service.logs, [...path, 'logs']),
        webhooks: validateWebhooks(service.webhooks, [...path, 'webhooks']),
    }
}

/** services.<name>.webhooks: provider to the name of the environment variable with its signing secret. */
function validateWebhooks(value: unknown, at: Path): Array<{ provider: SignedProvider; variable: string }> {
    if (value === undefined) {
        return []
    }
    const webhooks = mapping(value, at, SIGNED_PROVIDERS, 'webhooks')
    const entries: Array<{ provider: SignedProvider; variable: string }> = []
    for (const provider of SIGNED_PROVIDERS) {
        const variable = webhooks[provider]
        if (variable === undefined) {
            continue
        }
        if (typeof variable !== 'string' || !isVariableName(variable)) {
            throw new Problem(
                [...at, provider],
                'must be the name of an environment variable that holds the signing secret, such as STRIPE_WEBHOOK_SECRET; the secret itself does not belong in this file.'
            )
        }
        entries.push({ provider, variable })
    }
    return entries
}

const LOG_PATH_RULE =
    'must be the path of a log file, relative to the folder of this file or absolute, with a * at most in the file name.'

/** services.<name>.logs: a list of paths, or of mappings with path and name. */
function validateLogs(value: unknown, at: Path): Array<{ path: string; name: string }> {
    if (value === undefined) {
        return []
    }
    if (!Array.isArray(value)) {
        throw new Problem(at, 'must be a list of log files, each a path or a mapping with path and name.')
    }
    const logs: Array<{ path: string; name: string }> = []
    for (const [index, item] of (value as unknown[]).entries()) {
        let file: unknown = item
        let name: unknown
        if (isMapping(item)) {
            const log = mapping(item, [...at, index], ['path', 'name'], 'a log file')
            file = log.path
            name = log.name
        }
        if (typeof file !== 'string' || file === '' || printable(file) !== file || path.dirname(file).includes('*')) {
            throw new Problem(isMapping(item) ? [...at, index, 'path'] : [...at, index], LOG_PATH_RULE)
        }
        if (
            name !== undefined &&
            (typeof name !== 'string' || name === '' || name.length > 255 || printable(name) !== name)
        ) {
            throw new Problem(
                [...at, index, 'name'],
                'must be a name of 1 to 255 characters without control characters.'
            )
        }
        const named = typeof name === 'string' ? name : defaultLogName(file)
        if (logs.some((log) => log.name === named)) {
            throw new Problem(
                [...at, index],
                `is named ${printable(named)} like another log file of this service; give it a name of its own with name:.`
            )
        }
        logs.push({ path: file, name: named })
    }
    return logs
}

function isMapping(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

/** A mapping that has no other keys than the ones the format knows. */
function mapping(value: unknown, path: Path, allowed: readonly string[], what: string): Record<string, unknown> {
    if (!isMapping(value)) {
        throw new Problem(
            path.length === 0 ? null : path,
            `must be a mapping with the ${allowed.length === 1 ? 'key' : 'keys'} ${list(allowed)}.`
        )
    }
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) {
            throw new Problem([...path, key], `is not a key Hopwire knows; ${what} takes ${list(allowed)}.`)
        }
    }
    return value
}

/** A boolean that defaults to false. YAML 1.2 knows true and false only: yes, on and 1 are not booleans. */
function boolean(value: unknown, path: Path): boolean {
    if (value === undefined) {
        return false
    }
    if (typeof value !== 'boolean') {
        throw new Problem(path, 'must be true or false.')
    }
    return value
}

function list(names: readonly string[]): string {
    return names.length === 1
        ? String(names[0])
        : `${names.slice(0, -1).join(', ')} and ${String(names[names.length - 1])}`
}

/** `services.api.local`, `p2p.allow[0]`; a name that is not a plain word is quoted: `services["my app"].local`. */
function formatPath(path: Path): string {
    return path
        .map((segment, index) => {
            if (typeof segment === 'number') {
                return `[${segment}]`
            }
            if (/^[A-Za-z0-9_-]+$/.test(segment)) {
                return index === 0 ? segment : `.${segment}`
            }
            return `[${JSON.stringify(printable(segment))}]`
        })
        .join('')
}
