import {
    changedSettings,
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
 * The Settings tab: who reaches the service and what is recorded, a row each. Enter on a row says what the change
 * does and asks whether it is for this run or goes into hopwire.yaml; the tunnel then restarts under the view.
 */

/** What the tab keeps between frames. */
export interface SettingsState {
    access: SettingsAccess
    /** The settings this process started with, for "changed in this run" */
    atStart: TunnelSettings
    /** Earlier settings of this run, the newest last, for undo */
    history: TunnelSettings[]
    cursor: number
    /** Why the last change did not take; shown until the next one */
    problem: string | null
    /** The change box is open for this setting, at this choice */
    box: { id: SettingId; choice: number } | null
}

export interface SettingRow {
    id: SettingId
    group: string
    label: string
    what: string
}

/** The rows of the tab, in the order they are shown. */
export function settingRows(settings: TunnelSettings): SettingRow[] {
    const one = settings.services.length === 1
    return [
        ...settings.services.map((service): SettingRow => ({
            id: `public:${service.name}`,
            group: 'Reach',
            label: one ? 'Public URL' : `Public URL of ${service.name}`,
            what: 'a public HTTPS address through the edge',
        })),
        {
            id: 'share',
            group: 'Reach',
            label: 'Share with teammates',
            what: 'direct P2P: connect and watch with your keys',
        },
        { id: 'team', group: 'Reach', label: '  Team only', what: 'only machines of your organisation (Team plan)' },
        {
            id: 'relay',
            group: 'Reach',
            label: '  Relay',
            what: 'through the edge when no direct connection comes about',
        },
        {
            id: 'websocket',
            group: 'Recording',
            label: 'WebSocket messages',
            what: 'both directions, up to 64 KiB per message',
        },
        {
            id: 'agent',
            group: 'Recording',
            label: 'Coding agents',
            what: 'an agent on this machine can read and replay',
        },
    ]
}

/** What a change does, in the words the user confirms. Turning something on that opens the service says to whom. */
export function changeSentence(id: SettingId, on: boolean): string {
    if (id.startsWith('public:')) {
        return on
            ? 'Anyone who knows the address can call your service through the Hopwire edge. It needs an account (hopwire login), and the requests pass through the edge.'
            : 'The public address stops working. Requests to it are no longer answered by your service.'
    }
    switch (id) {
        case 'share':
            return on
                ? 'Teammates with your keys can call your service and read the traffic log: headers and bodies as captured, credentials included, earlier runs too. Direct P2P, end-to-end encrypted, no servers of ours.'
                : 'Teammates lose the connection: nobody can call your service or follow the log any more. Team only and Relay go off with it.'
        case 'team':
            return on
                ? 'Only machines of the members of your organisation get in (Team plan). The control plane of your account names their keys and gets the key of this machine; your traffic still passes none.'
                : 'Anyone with your keys gets in again, not only your organisation. Relay goes off with it.'
        case 'relay':
            return on
                ? 'Teammates whose network allows no direct connection come in through the edge of your account. End-to-end encrypted: the edge passes on bytes it cannot read, and sees addresses, your organisation, keys and byte counts. Turns on Team only.'
                : 'Teammates connect directly only. One whose network allows no direct connection no longer gets in.'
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

/** The choices of the change box. */
export function changeChoices(access: SettingsAccess, on: boolean): string[] {
    const turn = on ? 'Turn on' : 'Turn off'
    return [
        `${turn} for this run`,
        access.file.exists ? `${turn} and save to ${access.file.shown}` : `${turn} and create ${access.file.shown}`,
        'Cancel',
    ]
}

function highlight(look: TerminalLook): string {
    const light = look.palette.mark === null
    return look.truecolor ? (light ? '48;2;226;232;240' : '48;2;30;41;59') : light ? '48;5;254' : '48;5;237'
}

/** The label of a setting without its indent, for sentences. */
export function settingName(settings: TunnelSettings, id: SettingId): string {
    return (
        settingRows(settings)
            .find((row) => row.id === id)
            ?.label.trim() ?? id
    )
}

export function settingsLines(state: State, ui: Ui, width: number, height: number): Line[] {
    const { look } = ui
    const { palette } = look
    const view = state.settings
    if (view === null) {
        return []
    }
    const settings = view.access.current
    const rows = settingRows(settings)
    const labels = Math.max(...rows.map((row) => row.label.length)) + 2
    const lines: Line[] = []
    let group = ''
    rows.forEach((row, index) => {
        if (row.group !== group) {
            group = row.group
            lines.push({ text: '' }, { text: ` ${bold(look, group)}` })
        }
        const reason = unavailable(settings, row.id)
        const on = settingValue(settings, row.id)
        const value =
            reason !== null && !on ? muted(look, '-') : on ? paint(look, 'on', palette.ok, true) : muted(look, 'off')
        const current = index === view.cursor
        const text = `${current ? paint(look, '▌', palette.green) : ' '} ${fit(row.label, labels)}${fit(value, 6)}${muted(look, reason !== null && !on ? reason : row.what)}`
        lines.push({
            text: current ? onBackground(fit(text, width), highlight(look)) : text,
            hits: hitLine(`setting:${index}`, width),
        })
    })
    const changed = changedSettings(view.atStart, settings).map(
        (id) => `${settingName(settings, id)} ${settingValue(settings, id) ? 'on' : 'off'}`
    )
    const left = ` ${muted(look, 'Changed in this run:')} ${changed.length === 0 ? muted(look, 'nothing') : changed.join(', ')}`
    const file = view.access.file.exists
        ? `${muted(look, 'file:')} ${view.access.file.shown} `
        : muted(look, `no ${view.access.file.shown} here yet; saving creates it `)
    lines.push({ text: '' }, { text: sides(left, file, width) })
    if (view.problem !== null && !state.restarting) {
        lines.push({ text: '' })
        for (const part of wrap(`Not changed: ${view.problem}`, Math.max(width - 2, 20))) {
            lines.push({ text: ` ${paint(look, part, palette.err)}` })
        }
    }
    if (state.restarting) {
        lines.push(
            { text: '' },
            { text: ` ${paint(look, 'The tunnel is restarting with the new settings…', palette.info)}` }
        )
    }
    const filled = Array.from({ length: height }, (_, row) => lines[row] ?? { text: '' })
    return view.box === null ? filled : withBox(ui, filled, view, width)
}

/** The change box over the rows: what the change does, and the choices. */
function withBox(ui: Ui, lines: Line[], view: SettingsState, width: number): Line[] {
    const { look } = ui
    const { box } = view
    if (box === null) {
        return lines
    }
    const settings = view.access.current
    const on = !settingValue(settings, box.id)
    const inner = Math.min(Math.max(width - 8, 30), 64)
    const title = settingName(settings, box.id)
    const text = [
        ...wrap(changeSentence(box.id, on), inner - 2),
        ...wrap('The tunnel restarts for it; a request that arrives in that moment fails.', inner - 2),
    ]
    const bar = muted(look, '│')
    const content: Line[] = [
        { text: muted(look, `┌ ${title} ${'─'.repeat(Math.max(inner - title.length - 2, 0))}┐`) },
        ...text.map((part) => ({ text: `${bar} ${fit(part, inner - 2)} ${bar}` })),
        { text: `${bar}${' '.repeat(inner)}${bar}` },
        ...changeChoices(view.access, on).map((choice, index) => {
            const current = index === box.choice
            const label = ` ${current ? paint(look, '▸', look.palette.green, true) : ' '} ${fit(choice, inner - 4)} `
            return {
                text: `${bar}${current ? onBackground(label, highlight(look)) : label}${bar}`,
                hits: [{ from: 0, to: inner + 2, id: `choice:${index}` }],
            }
        }),
        { text: muted(look, `└${'─'.repeat(inner)}┘`) },
    ]
    const x = Math.max(Math.min(4, width - inner - 2), 0)
    const y = Math.max(Math.min(2, lines.length - content.length), 0)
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
