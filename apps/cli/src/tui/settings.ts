import { shortKey } from '../output.js'
import {
    authUser,
    changedSettings,
    isOn,
    settingKind,
    settingValue,
    unavailable,
    type SettingId,
    type SettingsAccess,
    type TunnelSettings,
} from '../settings.js'
import { paint, wrap, type TerminalLook } from '../terminal.js'
import { bold, muted } from './chrome.js'
import type { Line } from './screen.js'
import { hitLine, type State, type Ui } from './state.js'
import { after, clip, fit, onBackground, sides } from './text.js'

/**
 * The Settings tab: every setting of the tunnel, a row each. Enter on a row says what a change does, takes what has
 * to be typed, and asks whether the change is for this run or goes into hopwire.yaml; the tunnel then restarts under
 * the view. What is set by how the tunnel was started (ports, the target, custom domains) is shown between the rows.
 */

export interface BoxField {
    label: string
    value: string
    /** A password: drawn as dots, never as its text */
    masked: boolean
}

/** What a choice of the box does. `remove` names the entry of a list. */
export interface BoxChoice {
    label: string
    action: 'apply' | 'off' | 'remove' | 'cancel'
    save: boolean
    remove?: number
}

export interface SettingsBox {
    id: SettingId
    fields: BoxField[]
    /** What has the keyboard: a field by its position, then the choices */
    focus: number
    /** Why what was typed cannot be taken */
    problem: string | null
    /** A line that was looked up for this box (whether Git ignores the file) */
    note: string | null
}

/** What the tab keeps between frames. */
export interface SettingsState {
    access: SettingsAccess
    /** The settings this process started with, for "changed in this run" */
    atStart: TunnelSettings
    /** Earlier settings of this run, the newest last, for undo */
    history: TunnelSettings[]
    cursor: number
    /** First line of the rows that is shown */
    top: number
    /** Why the last change did not take; shown until the next one */
    problem: string | null
    box: SettingsBox | null
}

export interface SettingRow {
    id: SettingId
    label: string
    what: string
}

type Item = { row: SettingRow } | { title: string } | { info: string }

const SERVICE_ROWS: Array<[field: string, label: string, what: string]> = [
    ['name', 'Name', 'the label in the log, and what a teammate passes to --service'],
    ['public', 'Public URL', 'a public HTTPS address through the edge'],
    ['subdomain', '  Subdomain', 'a name your organisation reserved; empty takes its fixed URL'],
    ['auth', '  Basic Auth', 'the edge asks public requests for a user and a password'],
    ['logs', 'Log files', 'new entries are shown next to the requests'],
]

const SHARED_ROWS: Array<[id: SettingId, label: string, what: string]> = [
    ['share', 'Share with teammates', 'direct P2P: connect and watch with your keys'],
    ['team', '  Team only', 'only machines of your organisation (Team plan)'],
    ['relay', '  Relay', 'through the edge when no direct connection comes about'],
    ['allow', '  Allowed keys', 'the only keys that get in; none lets in everyone with your keys'],
]

const RECORDING_ROWS: Array<[id: SettingId, label: string, what: string]> = [
    ['websocket', 'WebSocket messages', 'both directions, up to 64 KiB per message'],
    ['agent', 'Coding agents', 'an agent on this machine can read and replay'],
]

/** Everything the tab shows, in order: titles, the rows that can be picked, and lines of facts between them. */
function items(access: SettingsAccess): Item[] {
    const settings = access.current
    const list: Item[] = []
    const several = settings.services.length > 1
    settings.services.forEach((service, index) => {
        list.push({ title: several ? `Service ${service.name}` : 'Service' })
        for (const [field, label, what] of SERVICE_ROWS) {
            list.push({ row: { id: `${index}:${field}` as SettingId, label, what } })
        }
        list.push({ info: `${'Forwards'.padEnd(16)}${access.facts.entries[index] ?? ''} → ${service.target}` })
        const domains = access.facts.customDomains[index] ?? []
        list.push({
            info: `${'Custom domains'.padEnd(16)}${domains.length === 0 ? 'none' : domains.join(', ')}  (managed in your account, on the website)`,
        })
    })
    list.push({ title: 'Teammates' })
    for (const [id, label, what] of SHARED_ROWS) {
        list.push({ row: { id, label, what } })
    }
    list.push({ title: 'Recording' })
    for (const [id, label, what] of RECORDING_ROWS) {
        list.push({ row: { id, label, what } })
    }
    list.push({
        info: `${'Inspector'.padEnd(16)}${access.facts.inspector ?? 'off (--no-inspect)'}`,
    })
    list.push({ info: 'Ports, the target and the inspector are set when the tunnel is started.' })
    return list
}

/** The rows that can be picked, in the order they are shown. */
export function settingRows(access: SettingsAccess): SettingRow[] {
    return items(access).flatMap((item) => ('row' in item ? [item.row] : []))
}

/** The label of a setting without its indent, for sentences; of a service among several with its name. */
export function settingName(access: SettingsAccess, id: SettingId): string {
    const label =
        settingRows(access)
            .find((row) => row.id === id)
            ?.label.trim() ?? id
    const index = /^(\d+):/.exec(id)?.[1]
    const service = index === undefined ? undefined : access.current.services[Number(index)]
    return access.current.services.length > 1 && service !== undefined ? `${label} of ${service.name}` : label
}

/** The value of a setting as the row shows it. A password is never part of it. */
export function shownValue(settings: TunnelSettings, id: SettingId): string {
    const value = settingValue(settings, id)
    switch (settingKind(id)) {
        case 'switch':
            return value === true ? 'on' : 'off'
        case 'auth':
            return typeof value === 'string' ? `on (user ${authUser(value)})` : 'off'
        case 'text':
            return typeof value === 'string' ? value : 'fixed URL'
        default: {
            const list = Array.isArray(value) ? value : []
            if (id === 'allow') {
                return list.length === 0 ? 'everyone' : list.length === 1 ? '1 key' : `${list.length} keys`
            }
            return list.length === 0 ? 'none' : list.length === 1 ? '1 file' : `${list.length} files`
        }
    }
}

/** What a change does, in the words the user confirms. Turning something on that opens the service says to whom. */
export function changeSentence(id: SettingId, on: boolean): string {
    const field = /^\d+:(\w+)$/.exec(id)?.[1]
    switch (field ?? id) {
        case 'public':
            return on
                ? 'Anyone who knows the address can call your service through the Hopwire edge. It needs an account (hopwire login), and the requests pass through the edge.'
                : 'The public address stops working. Requests to it are no longer answered by your service.'
        case 'name':
            return 'The name is the label of the service in the traffic log and the inspector, and what a teammate passes to hopwire connect --service.'
        case 'subdomain':
            return 'The public URL is served under this name. It must be one your organisation reserved in its account; leave the field empty for the fixed URL of your organisation.'
        case 'auth':
            return 'The edge asks every public request for this user and password before it reaches your machine. It protects the public URL only: the entry point on this machine and teammates over P2P are not asked.'
        case 'logs':
            return 'New entries of a log file of your service are shown next to the requests they were written during. Nothing written before is read, and the entries stay on this machine unless you share them.'
        case 'share':
            return on
                ? 'Teammates with your keys can call your service and read the traffic log: headers and bodies as captured, credentials included, earlier runs too. Direct P2P, end-to-end encrypted, no servers of ours.'
                : 'Teammates lose the connection: nobody can call your service or follow the log any more. Team only and Relay go off with it.'
        case 'team':
            return on
                ? 'Only machines of the members of your organisation get in (Team plan). The control plane of your account names their keys and gets the key of this machine; your traffic still passes none. The list of allowed keys is emptied: the team is the list.'
                : 'Anyone with your keys gets in again, not only your organisation. Relay goes off with it.'
        case 'relay':
            return on
                ? 'Teammates whose network allows no direct connection come in through the edge of your account. End-to-end encrypted: the edge passes on bytes it cannot read, and sees addresses, your organisation, keys and byte counts. Turns on Team only.'
                : 'Teammates connect directly only. One whose network allows no direct connection no longer gets in.'
        case 'allow':
            return "Only the keys on this list may connect and watch. A key is what hopwire id prints on the teammate's machine. With no key on the list, everyone who has your keys gets in."
        case 'websocket':
            return on
                ? 'The messages of WebSockets are recorded in both directions, up to 64 KiB per message.'
                : 'Only the handshake of a WebSocket is recorded, not its messages.'
        default:
            return on
                ? 'A coding agent on this machine can read the traffic and replay it through hopwire mcp. What it reads goes to its model provider.'
                : 'hopwire mcp can no longer read or replay the traffic of this tunnel.'
    }
}

/** The fields a box opens with: what is typed for this setting. */
export function boxFields(settings: TunnelSettings, id: SettingId): BoxField[] {
    const value = settingValue(settings, id)
    switch (settingKind(id)) {
        case 'text':
            return [
                {
                    label: id.endsWith(':name') ? 'Name' : 'Subdomain',
                    value: typeof value === 'string' ? value : '',
                    masked: false,
                },
            ]
        case 'auth':
            return [
                { label: 'User', value: typeof value === 'string' ? authUser(value) : '', masked: false },
                { label: 'Password', value: '', masked: true },
            ]
        case 'list':
            return [{ label: id === 'allow' ? 'Add a key' : 'Add a file', value: '', masked: false }]
        default:
            return []
    }
}

/** The choices of the box for a setting. */
export function boxChoices(access: SettingsAccess, id: SettingId): BoxChoice[] {
    const settings = access.current
    const file = access.file.exists ? `save to ${access.file.shown}` : `create ${access.file.shown}`
    const pair = (label: string, action: BoxChoice['action'], remove?: number): BoxChoice[] => [
        { label: `${label} for this run`, action, save: false, remove },
        { label: `${label} and ${file}`, action, save: true, remove },
    ]
    const cancel: BoxChoice = { label: 'Cancel', action: 'cancel', save: false }
    const value = settingValue(settings, id)
    switch (settingKind(id)) {
        case 'switch':
            return [...pair(isOn(settings, id) ? 'Turn off' : 'Turn on', 'apply'), cancel]
        case 'text':
            return [...pair('Change', 'apply'), cancel]
        case 'auth':
            return [
                ...pair(value === null ? 'Turn on' : 'Change', 'apply'),
                ...(value === null ? [] : pair('Turn off', 'off')),
                cancel,
            ]
        default: {
            const list = Array.isArray(value) ? value : []
            return [
                ...pair('Add', 'apply'),
                // A long list is shortened here; the file has all of it
                ...list
                    .slice(0, 4)
                    .flatMap((entry, index) =>
                        pair(`Remove ${id === 'allow' ? shortKey(entry) : clip(entry, 24)}`, 'remove', index)
                    ),
                cancel,
            ]
        }
    }
}

function highlight(look: TerminalLook): string {
    const light = look.palette.mark === null
    return look.truecolor ? (light ? '48;2;226;232;240' : '48;2;30;41;59') : light ? '48;5;254' : '48;5;237'
}

/** The rows of the tab that are not the two lines at its bottom. */
function rowLines(ui: Ui, view: SettingsState, width: number): { lines: Line[]; cursorLine: number } {
    const { look } = ui
    const { palette } = look
    const settings = view.access.current
    const list = items(view.access)
    const labels = Math.max(...list.flatMap((item) => ('row' in item ? [item.row.label.length] : []))) + 2
    const lines: Line[] = []
    let index = -1
    let cursorLine = 0
    for (const item of list) {
        if ('title' in item) {
            lines.push({ text: '' }, { text: ` ${bold(look, item.title)}` })
        } else if ('info' in item) {
            lines.push({ text: `   ${muted(look, item.info)}` })
        } else {
            index += 1
            const { row } = item
            const reason = unavailable(settings, row.id)
            const shown = shownValue(settings, row.id)
            const on = settingKind(row.id) === 'switch' ? isOn(settings, row.id) : shown !== 'off' && shown !== 'none'
            const off = reason !== null && !isOn(settings, row.id) && settingKind(row.id) !== 'text'
            const value = off
                ? muted(look, '-')
                : on && shown !== 'everyone' && shown !== 'fixed URL'
                  ? paint(look, shown, palette.ok, settingKind(row.id) === 'switch')
                  : muted(look, shown)
            const current = index === view.cursor
            if (current) {
                cursorLine = lines.length
            }
            const text = `${current ? paint(look, '▌', palette.green) : ' '} ${fit(row.label, labels)}${fit(value, 18)}${muted(look, reason ?? row.what)}`
            lines.push({
                text: current ? onBackground(fit(text, width), highlight(look)) : text,
                hits: hitLine(`setting:${index}`, width),
            })
        }
    }
    return { lines, cursorLine }
}

export function settingsLines(state: State, ui: Ui, width: number, height: number): Line[] {
    const { look } = ui
    const { palette } = look
    const view = state.settings
    if (view === null) {
        return []
    }
    const settings = view.access.current
    const { lines, cursorLine } = rowLines(ui, view, width)
    // The rows scroll so that the picked one is in view; the two lines at the bottom stand still
    const room = Math.max(height - 2, 1)
    view.top = Math.min(
        Math.max(Math.min(view.top, cursorLine - 1), cursorLine - room + 2, 0),
        Math.max(lines.length - room, 0)
    )
    const shown = lines.slice(view.top, view.top + room)

    const changed = changedSettings(view.atStart, settings).map((id) =>
        settingKind(id) === 'switch'
            ? `${settingName(view.access, id)} ${isOn(settings, id) ? 'on' : 'off'}`
            : settingName(view.access, id)
    )
    const left = ` ${muted(look, 'Changed in this run:')} ${changed.length === 0 ? muted(look, 'nothing') : changed.join(', ')}`
    const file = view.access.file.exists
        ? `${muted(look, 'file:')} ${view.access.file.shown} `
        : muted(look, `no ${view.access.file.shown} here yet; saving creates it `)
    const status = state.restarting
        ? ` ${paint(look, 'The tunnel is restarting with the new settings…', palette.info)}`
        : view.problem !== null
          ? ` ${paint(look, `Not changed: ${view.problem}`, palette.err)}`
          : lines.length > room
            ? muted(look, ` rows ${view.top + 1} to ${Math.min(view.top + room, lines.length)} of ${lines.length}`)
            : ''
    const filled = [
        ...Array.from({ length: room }, (_, row) => shown[row] ?? { text: '' }),
        { text: status },
        { text: sides(left, file, width) },
    ].slice(0, height)
    return view.box === null ? filled : withBox(ui, filled, view, width)
}

/** The change box over the rows: what the change does, what is typed, and the choices. */
function withBox(ui: Ui, lines: Line[], view: SettingsState, width: number): Line[] {
    const { look } = ui
    const { box } = view
    if (box === null) {
        return lines
    }
    const settings = view.access.current
    const inner = Math.min(Math.max(width - 8, 30), 70)
    const title = settingName(view.access, box.id)
    const kind = settingKind(box.id)
    const text = [
        ...wrap(changeSentence(box.id, kind === 'switch' ? !isOn(settings, box.id) : true), inner - 2),
        ...(box.note === null ? [] : wrap(box.note, inner - 2)),
        ...wrap('The tunnel restarts for it; a request that arrives in that moment fails.', inner - 2),
    ]
    const bar = muted(look, '│')
    const blank: Line = { text: `${bar}${' '.repeat(inner)}${bar}` }
    const fields: Line[] = box.fields.map((field, index) => {
        const focused = index === box.focus
        const shown = field.masked ? '•'.repeat([...field.value].length) : field.value
        const cursor = focused ? paint(look, '▏', look.palette.green) : ''
        const label = fit(`${field.label}:`, 12)
        const room = inner - 16
        // The end of a long text is what is being typed
        const tail = [...shown].slice(-room).join('')
        const line = ` ${focused ? paint(look, '▸', look.palette.green, true) : ' '} ${focused ? bold(look, label) : label}${fit(`${tail}${cursor}`, room)} `
        return {
            text: `${bar}${focused ? onBackground(line, highlight(look)) : line}${bar}`,
            hits: [{ from: 0, to: inner + 2, id: `field:${index}` }],
        }
    })
    const problem: Line[] =
        box.problem === null
            ? []
            : wrap(box.problem, inner - 2).map((part) => ({
                  text: `${bar} ${fit(paint(look, part, look.palette.err), inner - 2)} ${bar}`,
              }))
    const choices: Line[] = boxChoices(view.access, box.id).map((choice, index) => {
        const current = box.fields.length + index === box.focus
        const label = ` ${current ? paint(look, '▸', look.palette.green, true) : ' '} ${fit(choice.label, inner - 4)} `
        return {
            text: `${bar}${current ? onBackground(label, highlight(look)) : label}${bar}`,
            hits: [{ from: 0, to: inner + 2, id: `choice:${index}` }],
        }
    })
    const content: Line[] = [
        { text: muted(look, `┌ ${title} ${'─'.repeat(Math.max(inner - title.length - 2, 0))}┐`) },
        ...text.map((part) => ({ text: `${bar} ${fit(part, inner - 2)} ${bar}` })),
        ...(fields.length > 0 ? [blank, ...fields] : []),
        ...problem,
        blank,
        ...choices,
        { text: muted(look, `└${'─'.repeat(inner)}┘`) },
    ]
    const x = Math.max(Math.min(4, width - inner - 2), 0)
    // A box taller than the tab keeps its end in view: the choices are what is acted on
    const y = Math.min(1, lines.length - content.length)
    return lines.map((line, row) => {
        const part = content[row - y]
        if (part === undefined) {
            return line
        }
        return {
            text: `${fit(clip(line.text, x, false), x)}${part.text}${after(line.text, x + inner + 2)}`,
            hits: (part.hits ?? []).map((hit) => ({ ...hit, from: hit.from + x, to: hit.to + x })),
        }
    })
}
