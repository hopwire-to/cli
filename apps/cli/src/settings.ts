import { readFile, writeFile } from 'node:fs/promises'
import { isMap, isNode, isScalar, parseDocument, type Document, type Pair, type YAMLMap } from 'yaml'
import { isPublicKeyHex, isReservableSubdomain } from '@hopwire/protocol'
import { basicAuthVariable, isServiceName, parseConfig, type HopwireConfig } from './config.js'
import { renderConfig } from './config-template.js'
import { HopwireError, errorCode } from './errors.js'
import { defaultLogName } from './log-follow.js'

/**
 * The settings of a tunnel as the Settings tab of the full-screen view shows and changes them: who reaches the
 * service, under which name and address, behind which login, and what is recorded. A change restarts the tunnel with
 * the new settings; it lasts for the run, or is written to hopwire.yaml when the user saves it.
 */

export interface LogFile {
    /** As it was given: relative to the folder of hopwire.yaml, or to the working directory for hopwire http */
    path: string
    name: string
}

export interface ServiceSettings {
    name: string
    /** Origin of the local service; shown, not changed here */
    target: string
    public: boolean
    /** The subdomain of the public URL; null takes the fixed URL of the organisation */
    subdomain: string | null
    /** `user:password` the edge asks of every public request; null without. Kept in memory, never shown */
    basicAuth: string | null
    logs: LogFile[]
}

export interface TunnelSettings {
    /** Teammates reach the service and follow the log over P2P */
    share: boolean
    /** Only machines of the organisation's members; needs share */
    team: boolean
    /** Teammates without a direct connection come in through the edge; needs team */
    relay: boolean
    /** The only public keys that may connect and watch; empty lets every key in. Needs share, not with team */
    allow: string[]
    /** The messages of WebSockets are recorded */
    websocket: boolean
    /** A coding agent on this machine can read the traffic */
    agent: boolean
    /** In the order of the file; one for hopwire http */
    services: ServiceSettings[]
}

type Switch = 'share' | 'team' | 'relay' | 'websocket' | 'agent'
type ServiceField = 'public' | 'name' | 'subdomain' | 'auth' | 'logs'

/** A setting by its name in the page; one of a service starts with the position of the service. */
export type SettingId = Switch | 'allow' | `${number}:${ServiceField}`

/** What a setting is, which decides how it is shown and changed. */
export type SettingKind = 'switch' | 'text' | 'auth' | 'list'

/** The value of a setting: on or off, a text (null for none), or a list. */
export type SettingValue = boolean | string | null | string[]

function serviceField(id: SettingId): { index: number; field: ServiceField } | null {
    const match = /^(\d+):(public|name|subdomain|auth|logs)$/.exec(id)
    return match === null ? null : { index: Number(match[1]), field: match[2] as ServiceField }
}

export function settingKind(id: SettingId): SettingKind {
    const field = serviceField(id)?.field
    if (id === 'allow' || field === 'logs') {
        return 'list'
    }
    if (field === 'auth') {
        return 'auth'
    }
    return field === 'name' || field === 'subdomain' ? 'text' : 'switch'
}

/** The value of one setting. Log files are their paths; Basic Auth is `user:password`. */
export function settingValue(settings: TunnelSettings, id: SettingId): SettingValue {
    const of = serviceField(id)
    if (of !== null) {
        const service = settings.services[of.index]
        if (service === undefined) {
            return null
        }
        switch (of.field) {
            case 'public':
                return service.public
            case 'name':
                return service.name
            case 'subdomain':
                return service.subdomain
            case 'auth':
                return service.basicAuth
            default:
                return service.logs.map((log) => log.path)
        }
    }
    return id === 'allow' ? settings.allow : settings[id as Switch]
}

/** Whether a switch is on; false for anything that is none. */
export function isOn(settings: TunnelSettings, id: SettingId): boolean {
    return settingValue(settings, id) === true
}

/** The user of a `user:password`. */
export function authUser(basicAuth: string): string {
    return basicAuth.split(':')[0] ?? ''
}

/** A name for a log file that no other of the service has. */
function logName(path: string, taken: readonly LogFile[]): string {
    const base = defaultLogName(path)
    let name = base
    for (let count = 2; taken.some((log) => log.name === name); count += 1) {
        name = `${base}-${count}`
    }
    return name
}

/**
 * The settings with one of them changed, and what follows from it: without sharing there is no team, no relay and
 * no list of keys; the relay is for the team only; the team is its own list.
 */
export function withSetting(settings: TunnelSettings, id: SettingId, value: SettingValue): TunnelSettings {
    const next: TunnelSettings = {
        ...settings,
        allow: [...settings.allow],
        services: settings.services.map((service) => ({ ...service, logs: [...service.logs] })),
    }
    const of = serviceField(id)
    if (of !== null) {
        const service = next.services[of.index]
        if (service === undefined) {
            return next
        }
        if (of.field === 'public' && typeof value === 'boolean') {
            service.public = value
        } else if (of.field === 'name' && typeof value === 'string') {
            service.name = value
        } else if (of.field === 'subdomain' && !Array.isArray(value) && typeof value !== 'boolean') {
            service.subdomain = value === '' ? null : value
        } else if (of.field === 'auth' && !Array.isArray(value) && typeof value !== 'boolean') {
            service.basicAuth = value
        } else if (of.field === 'logs' && Array.isArray(value)) {
            const kept = service.logs.filter((log) => value.includes(log.path))
            for (const path of value) {
                if (!kept.some((log) => log.path === path)) {
                    kept.push({ path, name: logName(path, kept) })
                }
            }
            service.logs = kept
        }
        return next
    }
    if (id === 'allow') {
        next.allow = Array.isArray(value) ? value.map((key) => key.toLowerCase()) : next.allow
    } else if (typeof value === 'boolean') {
        next[id as Switch] = value
    }
    if (id === 'relay' && value === true) {
        next.team = true
    }
    if (!next.share) {
        next.team = false
        next.relay = false
    }
    if (!next.team) {
        next.relay = false
    }
    if (next.team && id !== 'allow') {
        next.allow = []
    }
    return next
}

/** Why a setting cannot be changed as things are; null when it can. */
export function unavailable(settings: TunnelSettings, id: SettingId): string | null {
    if ((id === 'team' || id === 'relay' || id === 'allow') && !settings.share) {
        return 'needs sharing'
    }
    if (id === 'allow' && settings.team) {
        return 'with Team only the team is the list'
    }
    const of = serviceField(id)
    if (
        of !== null &&
        (of.field === 'subdomain' || of.field === 'auth') &&
        settings.services[of.index]?.public !== true
    ) {
        return 'needs the public URL'
    }
    return null
}

/** Why a typed value cannot be taken, as a sentence; null when it can. */
export function invalidValue(settings: TunnelSettings, id: SettingId, value: string): string | null {
    const of = serviceField(id)
    if (id === 'allow') {
        if (!isPublicKeyHex(value)) {
            return "A key is 64 hexadecimal characters: what hopwire id prints on the teammate's machine."
        }
        return settings.allow.includes(value.toLowerCase()) ? 'That key is on the list already.' : null
    }
    if (of === null) {
        return null
    }
    switch (of.field) {
        case 'name':
            if (!isServiceName(value)) {
                return 'A service name is 1 to 255 bytes without control characters.'
            }
            return settings.services.some((service, index) => index !== of.index && service.name === value)
                ? 'Another service has that name.'
                : null
        case 'subdomain':
            return value === '' || isReservableSubdomain(value)
                ? null
                : '3 to 63 lowercase letters, digits or hyphens; not starting or ending with a hyphen, not starting with t-.'
        case 'logs':
            if (value.trim() === '') {
                return 'Give the path of a log file.'
            }
            return settings.services[of.index]?.logs.some((log) => log.path === value)
                ? 'That file is followed already.'
                : null
        default:
            return null
    }
}

/** Why a user and a password cannot be taken for Basic Auth; null when they can. */
export function invalidAuth(user: string, password: string): string | null {
    if (user === '' || /[:\s\p{Cc}]/u.test(user)) {
        return 'The user must not be empty and holds no colon or space.'
    }
    if (password === '' || /\p{Cc}/u.test(password)) {
        return 'The password must not be empty.'
    }
    return null
}

/** Every setting of these settings, in the order of the page. */
export function settingIds(settings: TunnelSettings): SettingId[] {
    return [
        ...settings.services.flatMap((_, index): SettingId[] => [
            `${index}:name`,
            `${index}:public`,
            `${index}:subdomain`,
            `${index}:auth`,
            `${index}:logs`,
        ]),
        'share',
        'team',
        'relay',
        'allow',
        'websocket',
        'agent',
    ]
}

/** The settings that differ between two states. */
export function changedSettings(before: TunnelSettings, after: TunnelSettings): SettingId[] {
    return settingIds(after).filter(
        (id) => JSON.stringify(settingValue(before, id)) !== JSON.stringify(settingValue(after, id))
    )
}

/** The settings a hopwire.yaml has. */
export function settingsOfConfig(config: HopwireConfig, agent: boolean | undefined): TunnelSettings {
    return {
        share: config.share,
        team: config.team,
        relay: config.relay,
        allow: config.allow ?? [],
        websocket: config.captureWebSocket,
        agent: agent ?? config.agent ?? true,
        services: config.services.map((service) => ({
            name: service.name,
            target: service.local.origin,
            public: service.public,
            subdomain: service.subdomain,
            basicAuth: service.basicAuth,
            logs: service.logs.map((log) => ({ ...log })),
        })),
    }
}

/** A config with the settings of the page in place of its own. Services are matched by their position. */
export function configWithSettings(config: HopwireConfig, settings: TunnelSettings): HopwireConfig {
    return {
        ...config,
        share: settings.share,
        team: settings.team,
        relay: settings.relay,
        allow: settings.share && !settings.team && settings.allow.length > 0 ? settings.allow : null,
        captureWebSocket: settings.websocket,
        agent: settings.agent,
        // Without sharing there is nothing these could apply to
        allowAgents: settings.share && config.allowAgents,
        shareLogs: settings.share && config.shareLogs && settings.services.some((service) => service.logs.length > 0),
        services: config.services.map((service, index) => {
            const wanted = settings.services[index]
            return wanted === undefined
                ? service
                : {
                      ...service,
                      name: wanted.name,
                      public: wanted.public,
                      subdomain: wanted.public ? wanted.subdomain : service.subdomain,
                      basicAuth: wanted.public ? wanted.basicAuth : service.basicAuth,
                      logs: wanted.logs.map((log) => ({ ...log })),
                  }
        }),
    }
}

// --- the file ---

/** Where a line starts that holds this position of a text. */
function lineStart(text: string, at: number): number {
    return text.lastIndexOf('\n', at - 1) + 1
}

/** The position after the end of the line that holds this position; the text gets a last newline when it has none. */
function afterLine(text: string, at: number): { text: string; at: number } {
    const end = text.indexOf('\n', at)
    return end === -1 ? { text: `${text}\n`, at: text.length + 1 } : { text, at: end + 1 }
}

/** The indent of the file: the spaces of its first indented line that is not a comment; four when it has none. */
function indentUnit(text: string): string {
    return /^( +)[^\s#]/m.exec(text)?.[1] ?? '    '
}

/** A text as a YAML value: plain when nothing in it could be read as something else, in double quotes otherwise. */
export function yamlText(value: string): string {
    return /^[A-Za-z0-9_/][A-Za-z0-9_./*~ -]*$/.test(value) &&
        !/^(true|false|null|yes|no|on|off|~|-?[\d.]+)$/i.test(value) &&
        !value.endsWith(' ')
        ? value
        : JSON.stringify(value)
}

/** What stands at a key: one value on its line, or lines under it (already without the indent of the key). */
type Entry = string | string[]

function refuse(path: readonly string[], shown: string): never {
    throw new HopwireError(`${path.join('.')} in ${shown} cannot be changed from here; change it in the file.`)
}

function pairOf(map: YAMLMap, key: string): Pair | undefined {
    return map.items.find((item) => isScalar(item.key) && item.key.value === key)
}

/** The mapping a path leads through, as far as the file has it. */
function locate(
    document: Document,
    path: readonly string[]
): { map: YAMLMap; depth: number; pair: Pair | undefined } | null {
    let map: unknown = document.contents
    for (let depth = 0; depth < path.length; depth += 1) {
        if (!isMap(map)) {
            return null
        }
        const pair = pairOf(map, path[depth] ?? '')
        if (pair === undefined || depth === path.length - 1) {
            return { map, depth, pair }
        }
        // A name with nothing under it stops the way: what is missing goes under it
        if (isScalar(pair.value) && pair.value.value === null) {
            return { map, depth, pair }
        }
        map = pair.value
    }
    return null
}

/** The lines for keys that are missing, the entry at the last of them. */
function newLines(from: string, unit: string, names: readonly string[], entry: Entry): string {
    return names
        .map((name, index) => {
            const indent = `${from}${unit.repeat(index)}`
            const key = yamlText(name)
            if (index < names.length - 1) {
                return `${indent}${key}:\n`
            }
            return typeof entry === 'string'
                ? `${indent}${key}: ${entry}\n`
                : `${indent}${key}:\n${entry.map((line) => `${indent}${unit}${line}\n`).join('')}`
        })
        .join('')
}

/** The end of what a pair holds: of its value, or of its key when it has none. */
function pairEnd(pair: Pair): number | undefined {
    return (
        (isNode(pair.value) && !(isScalar(pair.value) && pair.value.value === null)
            ? pair.value.range?.[1]
            : undefined) ?? (isNode(pair.key) ? pair.key.range?.[1] : undefined)
    )
}

/**
 * A text of YAML without one key: its line, and the lines under it. A section that held nothing else goes with it
 * (auth: with only basic). Nothing else of the file is written anew.
 */
export function removeKey(text: string, path: readonly string[], shown: string): string {
    const document = parseDocument(text, { uniqueKeys: true, logLevel: 'error' })
    const found = locate(document, path)
    if (found === null || found.pair === undefined || found.depth !== path.length - 1) {
        return text
    }
    if (found.map.items.length === 1 && path.length > 1) {
        return removeKey(text, path.slice(0, -1), shown)
    }
    const { pair } = found
    const end = pairEnd(pair)
    if (!isScalar(pair.key) || pair.key.range == null || end === undefined) {
        return refuse(path, shown)
    }
    const from = lineStart(text, pair.key.range[0])
    const to = afterLine(text, Math.max(end - 1, pair.key.range[0]))
    return `${to.text.slice(0, from)}${to.text.slice(to.at)}`
}

/**
 * A text of YAML with one key set, by changing its value alone or adding its lines: nothing else of the file is
 * written anew, so comments, order, quotes and indentation stay exactly as they are. The YAML library is only asked
 * where things stand.
 */
export function setKey(text: string, path: readonly string[], entry: Entry, shown: string): string {
    const document = parseDocument(text, { uniqueKeys: true, logLevel: 'error' })
    const unit = indentUnit(text)
    const found = locate(document, path)
    if (found === null) {
        return refuse(path, shown)
    }
    const { map, depth, pair } = found
    const rest = path.slice(depth)
    if (pair === undefined) {
        // After the last entry of this mapping, at its indent
        const last = map.items[map.items.length - 1]
        const first = map.items[0]
        const end = last === undefined ? undefined : pairEnd(last)
        if (first === undefined || !isScalar(first.key) || first.key.range == null || end === undefined) {
            return refuse(path, shown)
        }
        const column = first.key.range[0] - lineStart(text, first.key.range[0])
        const place = afterLine(text, Math.max(end - 1, 0))
        return `${place.text.slice(0, place.at)}${newLines(' '.repeat(column), unit, rest, entry)}${place.text.slice(place.at)}`
    }
    if (!isScalar(pair.key) || pair.key.range == null) {
        return refuse(path, shown)
    }
    const keyStart = pair.key.range[0]
    const column = keyStart - lineStart(text, keyStart)
    const last = depth === path.length - 1
    if (isScalar(pair.value) && pair.value.value === null) {
        // A name with nothing under it (every key commented, or left empty)
        if (last && typeof entry === 'string') {
            const colon = text.indexOf(':', pair.key.range[1])
            return `${text.slice(0, colon + 1)} ${entry}${text.slice(colon + 1)}`
        }
        const place = afterLine(text, keyStart)
        const under =
            last && typeof entry !== 'string'
                ? entry.map((line) => `${' '.repeat(column)}${unit}${line}\n`).join('')
                : newLines(' '.repeat(column) + unit, unit, rest.slice(1), entry)
        return `${place.text.slice(0, place.at)}${under}${place.text.slice(place.at)}`
    }
    if (!last) {
        return refuse(path, shown)
    }
    if (typeof entry === 'string' && isScalar(pair.value) && pair.value.range != null) {
        const [start, end] = pair.value.range
        return `${text.slice(0, start)}${entry}${text.slice(end)}`
    }
    // Something of another shape stands there (a list in place of a value, or a list that changes): its lines are
    // replaced, at the place of the key
    const end = pairEnd(pair)
    if (end === undefined) {
        return refuse(path, shown)
    }
    const from = lineStart(text, keyStart)
    const to = afterLine(text, Math.max(end - 1, keyStart))
    return `${to.text.slice(0, from)}${newLines(' '.repeat(column), unit, [path[depth] ?? ''], entry)}${to.text.slice(to.at)}`
}

/** A text of YAML with one true or false set. */
export function setBoolean(text: string, path: readonly string[], value: boolean, shown: string): string {
    const document = parseDocument(text, { uniqueKeys: true, logLevel: 'error' })
    const found = locate(document, path)
    if (found === null) {
        return refuse(path, shown)
    }
    const there = found.depth === path.length - 1 ? found.pair?.value : undefined
    // Only a true, a false or nothing is replaced by a true or false
    if (
        there !== undefined &&
        there !== null &&
        !(isScalar(there) && (typeof there.value === 'boolean' || there.value === null))
    ) {
        return refuse(path, shown)
    }
    return setKey(text, path, value ? 'true' : 'false', shown)
}

/** A text of YAML with the name of a key changed. */
function renameKey(text: string, path: readonly string[], name: string, shown: string): string {
    const document = parseDocument(text, { uniqueKeys: true, logLevel: 'error' })
    const found = locate(document, path)
    const key = found?.depth === path.length - 1 ? found.pair?.key : undefined
    if (!isScalar(key) || key.range == null) {
        return refuse(path, shown)
    }
    return `${text.slice(0, key.range[0])}${yamlText(name)}${text.slice(key.range[1])}`
}

/** The lines of a list of log files: a path alone, or path and name when the name is its own. */
function logLines(logs: readonly LogFile[]): string[] {
    const lines: string[] = []
    logs.forEach((log, index) => {
        if (log.name === logName(log.path, logs.slice(0, index))) {
            lines.push(`- ${yamlText(log.path)}`)
        } else {
            lines.push(`- path: ${yamlText(log.path)}`, `  name: ${yamlText(log.name)}`)
        }
    })
    return lines
}

/**
 * The text of a hopwire.yaml with settings changed: only the keys that differ between `before` and `after` are
 * touched, so comments, order and everything else stay as the user wrote them. `before` is what the file held when it
 * was last read or written by this run. The file is read anew for every save, and everything else changed there stays.
 */
export function editConfigText(text: string, before: TunnelSettings, after: TunnelSettings, shown: string): string {
    if (parseDocument(text, { uniqueKeys: true, logLevel: 'error' }).errors.length > 0) {
        throw new HopwireError(`${shown} is no longer valid YAML; correct the file, then save again.`)
    }
    let edited = text
    const switches: Record<Switch, string[]> = {
        share: ['p2p', 'share'],
        team: ['p2p', 'team'],
        relay: ['p2p', 'relay'],
        websocket: ['capture', 'websocket'],
        agent: ['agent'],
    }
    const fallback: Record<Switch, boolean> = { share: false, team: false, relay: false, websocket: true, agent: true }
    const changed = changedSettings(before, after)
    // The names last: until then every service is found under the name the file has
    const ordered = [...changed.filter((id) => !id.endsWith(':name')), ...changed.filter((id) => id.endsWith(':name'))]
    for (const id of ordered) {
        const value = settingValue(after, id)
        const of = serviceField(id)
        if (id === 'allow') {
            edited =
                after.allow.length === 0
                    ? removeKey(edited, ['p2p', 'allow'], shown)
                    : setKey(
                          edited,
                          ['p2p', 'allow'],
                          after.allow.map((key) => `- ${key}`),
                          shown
                      )
            continue
        }
        if (of === null) {
            const path = switches[id as Switch]
            const inFile = parseDocument(edited).getIn(path)
            // A key the file holds already, changed there since the start, is left alone
            if ((typeof inFile === 'boolean' ? inFile : fallback[id as Switch]) !== value) {
                edited = setBoolean(edited, path, value === true, shown)
            }
            continue
        }
        const service = ['services', before.services[of.index]?.name ?? '']
        const wanted = after.services[of.index]
        if (wanted === undefined) {
            continue
        }
        switch (of.field) {
            case 'public':
                edited = setBoolean(edited, [...service, 'public'], wanted.public, shown)
                break
            case 'subdomain':
                edited =
                    wanted.subdomain === null
                        ? removeKey(edited, [...service, 'subdomain'], shown)
                        : setKey(edited, [...service, 'subdomain'], yamlText(wanted.subdomain), shown)
                break
            case 'auth':
                edited =
                    wanted.basicAuth === null
                        ? removeKey(edited, [...service, 'auth', 'basic'], shown)
                        : // The password stays out of the file: it names the variable to set it in (open 46)
                          setKey(
                              edited,
                              [...service, 'auth', 'basic'],
                              JSON.stringify(`${authUser(wanted.basicAuth)}:\${${basicAuthVariable(wanted.name)}}`),
                              shown
                          )
                break
            case 'logs':
                edited =
                    wanted.logs.length === 0
                        ? removeKey(edited, [...service, 'logs'], shown)
                        : setKey(edited, [...service, 'logs'], logLines(wanted.logs), shown)
                break
            case 'name':
                edited = renameKey(edited, service, wanted.name, shown)
                break
        }
    }
    // What is written must be a file hopwire up accepts
    // A variable it names need not be set yet: it is read when the file is started
    parseConfig(edited, shown, null)
    return edited
}

/** Writes changed settings into an existing hopwire.yaml. */
export async function saveToConfigFile(
    file: string,
    shown: string,
    before: TunnelSettings,
    after: TunnelSettings
): Promise<void> {
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (error) {
        throw new HopwireError(`${shown} cannot be read (${errorCode(error) ?? 'UNKNOWN'}); nothing was saved.`)
    }
    await writeFile(file, editConfigText(text, before, after, shown))
}

export interface NewConfig {
    file: string
    shown: string
    /** The edge and the control plane of the account; needed when the service is public */
    urls: { edgeUrl: URL; controlPlaneUrl: URL } | null
}

/**
 * Creates a hopwire.yaml for a tunnel started with hopwire http, with the text hopwire init writes and the settings of
 * this run. Never replaces a file.
 */
export async function createConfigFile(target: NewConfig, settings: TunnelSettings): Promise<void> {
    const [service] = settings.services
    if (service === undefined) {
        throw new HopwireError('There is no service to write; nothing was saved.')
    }
    if (service.public && target.urls === null) {
        throw new HopwireError(
            'A file with a public service names the edge of your account; run hopwire login first. Nothing was saved.'
        )
    }
    const template = renderConfig({
        services: [
            {
                name: service.name,
                local: new URL(service.target),
                public: service.public,
                subdomain: service.public ? service.subdomain : null,
                logs: [],
            },
        ],
        edgeUrl: service.public ? (target.urls?.edgeUrl ?? null) : null,
        controlPlaneUrl: service.public ? (target.urls?.controlPlaneUrl ?? null) : null,
        share: settings.share,
        team: settings.team,
        allowAgents: false,
        shareLogs: false,
    })
    // What the template has no answer for is set on top of it, from the defaults
    const written: TunnelSettings = {
        ...settings,
        relay: false,
        allow: [],
        websocket: true,
        agent: true,
        services: [{ ...service, basicAuth: null, logs: [] }],
    }
    const wanted: TunnelSettings = {
        ...settings,
        services: [{ ...service, basicAuth: service.public ? service.basicAuth : null }],
    }
    const text = editConfigText(template, written, wanted, target.shown)
    try {
        // wx: a file that is there is not replaced
        await writeFile(target.file, text, { flag: 'wx' })
    } catch (error) {
        throw new HopwireError(
            errorCode(error) === 'EEXIST'
                ? `${target.shown} exists already and hopwire http does not read it; change it there and start it with hopwire up. Nothing was saved.`
                : `${target.shown} cannot be written (${errorCode(error) ?? 'UNKNOWN'}); nothing was saved.`
        )
    }
}

/** What the tab shows of a tunnel besides its settings: set by how it was started, not changed from the view. */
export interface TunnelFacts {
    /** The entry point of each service, in their order */
    entries: string[]
    /** The inspector without the key of the run; null with --no-inspect */
    inspector: string | null
    /** The custom domains of each service as the edge named them, in their order */
    customDomains: string[][]
}

/** What the Settings tab works with: the settings that run, where a save goes, and how to save. */
export interface SettingsAccess {
    current: TunnelSettings
    facts: TunnelFacts
    /** The file a save writes, as it is shown; `exists` false when a save would create it */
    file: { shown: string; exists: boolean }
    /** Writes the settings to the file; resolves with the sentence about it */
    save: (settings: TunnelSettings) => Promise<string>
    /** Whether Git ignores the file a save writes: true, false, or null when that cannot be said */
    ignored: () => Promise<boolean | null>
}
