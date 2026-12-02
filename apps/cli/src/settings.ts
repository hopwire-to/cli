import { readFile, writeFile } from 'node:fs/promises'
import { isMap, isNode, isScalar, parseDocument } from 'yaml'
import { parseConfig, type HopwireConfig } from './config.js'
import { renderConfig } from './config-template.js'
import { HopwireError, errorCode } from './errors.js'

/**
 * The settings of a tunnel that can be changed while it runs, from the Settings tab of the full-screen view: who
 * reaches the service and what is recorded. A change restarts the tunnel with the new settings; it lasts for the run,
 * or is written to hopwire.yaml when the user saves it.
 */

export interface TunnelSettings {
    /** Teammates reach the service and follow the log over P2P */
    share: boolean
    /** Only machines of the organisation's members; needs share */
    team: boolean
    /** Teammates without a direct connection come in through the edge; needs team */
    relay: boolean
    /** The messages of WebSockets are recorded */
    websocket: boolean
    /** A coding agent on this machine can read the traffic */
    agent: boolean
    /** In the order of the file; one for hopwire http */
    services: Array<{ name: string; public: boolean }>
}

/** A setting by its name in the page: the public URL of a service is `public:<service>`. */
export type SettingId = 'share' | 'team' | 'relay' | 'websocket' | 'agent' | `public:${string}`

/** The value of one setting. */
export function settingValue(settings: TunnelSettings, id: SettingId): boolean {
    if (id.startsWith('public:')) {
        return settings.services.find((service) => `public:${service.name}` === id)?.public ?? false
    }
    return settings[id as 'share' | 'team' | 'relay' | 'websocket' | 'agent']
}

/**
 * The settings with one of them changed, and what follows from it: without sharing there is no team and no relay,
 * the relay is for the team only.
 */
export function withSetting(settings: TunnelSettings, id: SettingId, value: boolean): TunnelSettings {
    const next: TunnelSettings = { ...settings, services: settings.services.map((service) => ({ ...service })) }
    if (id.startsWith('public:')) {
        const service = next.services.find((entry) => `public:${entry.name}` === id)
        if (service !== undefined) {
            service.public = value
        }
        return next
    }
    next[id as 'share' | 'team' | 'relay' | 'websocket' | 'agent'] = value
    if (id === 'relay' && value) {
        next.team = true
    }
    if (!next.share) {
        next.team = false
        next.relay = false
    }
    if (!next.team) {
        next.relay = false
    }
    return next
}

/** Why a setting cannot be turned on as things are; null when it can. */
export function unavailable(settings: TunnelSettings, id: SettingId): string | null {
    if ((id === 'team' || id === 'relay') && !settings.share) {
        return 'needs sharing'
    }
    return null
}

/** The settings that differ between two states, as the ids of the page. */
export function changedSettings(before: TunnelSettings, after: TunnelSettings): SettingId[] {
    const ids: SettingId[] = [
        ...after.services.map((service): SettingId => `public:${service.name}`),
        'share',
        'team',
        'relay',
        'websocket',
        'agent',
    ]
    return ids.filter((id) => settingValue(before, id) !== settingValue(after, id))
}

/** The settings a hopwire.yaml has. */
export function settingsOfConfig(config: HopwireConfig, agent: boolean | undefined): TunnelSettings {
    return {
        share: config.share,
        team: config.team,
        relay: config.relay,
        websocket: config.captureWebSocket,
        agent: agent ?? config.agent ?? true,
        services: config.services.map((service) => ({ name: service.name, public: service.public })),
    }
}

/** A config with the settings of the page in place of its own. */
export function configWithSettings(config: HopwireConfig, settings: TunnelSettings): HopwireConfig {
    return {
        ...config,
        share: settings.share,
        team: settings.team,
        relay: settings.relay,
        captureWebSocket: settings.websocket,
        agent: settings.agent,
        // Without sharing there is nothing these could apply to
        allowAgents: settings.share && config.allowAgents,
        shareLogs: settings.share && config.shareLogs,
        services: config.services.map((service) => ({
            ...service,
            public: settings.services.find((entry) => entry.name === service.name)?.public ?? service.public,
        })),
    }
}

/** Where a setting stands in hopwire.yaml, and its value when the file leaves it out. */
function fileKey(id: SettingId): { path: string[]; fallback: boolean } {
    if (id.startsWith('public:')) {
        return { path: ['services', id.slice('public:'.length), 'public'], fallback: false }
    }
    switch (id) {
        case 'share':
            return { path: ['p2p', 'share'], fallback: false }
        case 'team':
            return { path: ['p2p', 'team'], fallback: false }
        case 'relay':
            return { path: ['p2p', 'relay'], fallback: false }
        case 'websocket':
            return { path: ['capture', 'websocket'], fallback: true }
        default:
            return { path: ['agent'], fallback: true }
    }
}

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

/**
 * A text of YAML with one true or false set, by changing that word alone or adding one line: nothing else of the
 * file is written anew, so comments, order, quotes and indentation stay exactly as they are. The YAML library is
 * only asked where things stand.
 */
export function setBoolean(text: string, path: readonly string[], value: boolean, shown: string): string {
    const document = parseDocument(text, { uniqueKeys: true, logLevel: 'error' })
    const refuse = (): never => {
        throw new HopwireError(`${path.join('.')} in ${shown} cannot be changed from here; change it in the file.`)
    }
    const word = value ? 'true' : 'false'
    const unit = indentUnit(text)
    let map: unknown = document.contents
    for (let depth = 0; depth < path.length; depth += 1) {
        if (!isMap(map)) {
            return refuse()
        }
        const key = path[depth] ?? ''
        const pair = map.items.find((item) => isScalar(item.key) && item.key.value === key)
        const rest = path.slice(depth)
        // The lines for what is missing from here on: sections first, the value last
        const lines = (from: string, names: readonly string[]): string =>
            names
                .map(
                    (name, index) =>
                        `${from}${unit.repeat(index)}${name}:${index === names.length - 1 ? ` ${word}` : ''}\n`
                )
                .join('')
        if (pair === undefined) {
            // After the last entry of this mapping, at its indent
            const last = map.items[map.items.length - 1]
            const first = map.items[0]
            if (last === undefined || first === undefined || !isScalar(first.key) || first.key.range == null) {
                return refuse()
            }
            const column = first.key.range[0] - lineStart(text, first.key.range[0])
            const end =
                (isNode(last.value) ? last.value.range?.[1] : undefined) ??
                (isNode(last.key) ? last.key.range?.[1] : undefined)
            if (end === undefined) {
                return refuse()
            }
            const place = afterLine(text, Math.max(end - 1, 0))
            return `${place.text.slice(0, place.at)}${lines(' '.repeat(column), rest)}${place.text.slice(place.at)}`
        }
        const last = depth === path.length - 1
        if (isScalar(pair.value) && pair.value.value === null && isScalar(pair.key) && pair.key.range != null) {
            // A name with nothing under it (every key commented, or left empty): the value, or the section, goes there
            const keyStart = pair.key.range[0]
            if (last) {
                const colon = text.indexOf(':', pair.key.range[1])
                return `${text.slice(0, colon + 1)} ${word}${text.slice(colon + 1)}`
            }
            const place = afterLine(text, keyStart)
            const column = keyStart - lineStart(text, keyStart)
            return `${place.text.slice(0, place.at)}${lines(' '.repeat(column) + unit, rest.slice(1))}${place.text.slice(place.at)}`
        }
        if (last) {
            if (!isScalar(pair.value) || typeof pair.value.value !== 'boolean' || pair.value.range == null) {
                return refuse()
            }
            const [start, end] = pair.value.range
            return `${text.slice(0, start)}${word}${text.slice(end)}`
        }
        map = pair.value
    }
    return refuse()
}

/**
 * The text of a hopwire.yaml with settings changed: only the keys that differ between `before` and `after` are
 * touched, so comments, order and everything else stay as the user wrote them. `before` is what the file held when it
 * was last read or written by this run. The file is read anew for every save: a key it holds already, because it was
 * changed there in the meantime, is left alone, and every other change made there stays.
 */
export function editConfigText(text: string, before: TunnelSettings, after: TunnelSettings, shown: string): string {
    let edited = text
    for (const id of changedSettings(before, after)) {
        const document = parseDocument(edited, { uniqueKeys: true, logLevel: 'error' })
        if (document.errors.length > 0) {
            throw new HopwireError(`${shown} is no longer valid YAML; correct the file, then save again.`)
        }
        const { path, fallback } = fileKey(id)
        const inFile = document.getIn(path)
        const now = typeof inFile === 'boolean' ? inFile : fallback
        const wanted = settingValue(after, id)
        if (now === wanted) {
            continue
        }
        edited = setBoolean(edited, path, wanted, shown)
    }
    // What is written must be a file hopwire up accepts
    parseConfig(edited, shown)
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
    serviceName: string
    /** Origin of the local service */
    local: URL
    subdomain: string | null
    /** The edge and the control plane of the account; needed when the service is public */
    urls: { edgeUrl: URL; controlPlaneUrl: URL } | null
}

/**
 * Creates a hopwire.yaml for a tunnel started with hopwire http, with the text hopwire init writes and the settings of
 * this run. Never replaces a file.
 */
export async function createConfigFile(target: NewConfig, settings: TunnelSettings): Promise<void> {
    const isPublic = settings.services[0]?.public ?? false
    if (isPublic && target.urls === null) {
        throw new HopwireError(
            'A file with a public service names the edge of your account; run hopwire login first. Nothing was saved.'
        )
    }
    const template = renderConfig({
        services: [
            {
                name: target.serviceName,
                local: target.local,
                public: isPublic,
                subdomain: isPublic ? target.subdomain : null,
                logs: [],
            },
        ],
        edgeUrl: isPublic ? (target.urls?.edgeUrl ?? null) : null,
        controlPlaneUrl: isPublic ? (target.urls?.controlPlaneUrl ?? null) : null,
        share: settings.share,
        team: settings.team,
        allowAgents: false,
        shareLogs: false,
    })
    // What the template has no answer for: set on top of it, from the defaults
    const written: TunnelSettings = { ...settings, relay: false, websocket: true, agent: true }
    const text = editConfigText(template, written, settings, target.shown)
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

/** What the Settings tab works with: the settings that run, where a save goes, and how to save. */
export interface SettingsAccess {
    current: TunnelSettings
    /** The file a save writes, as it is shown; `exists` false when a save would create it */
    file: { shown: string; exists: boolean }
    /** Writes the settings to the file; resolves with the sentence about it */
    save: (settings: TunnelSettings) => Promise<string>
}
