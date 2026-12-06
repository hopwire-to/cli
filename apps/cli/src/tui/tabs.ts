import { DOCS_URL } from '../output.js'
import { clock, paint, wrap, type TerminalLook } from '../terminal.js'
import { bold, muted } from './chrome.js'
import type { Line } from './screen.js'
import { hitLine, type State, type Ui } from './state.js'
import { fit, onBackground } from './text.js'

/**
 * The tabs beside Requests: Share (what to send to whom), Tools (what else Hopwire does with the traffic), Status
 * (the facts of the tunnel and what happened) and Help (the keys).
 */

function highlight(look: TerminalLook): string {
    const light = look.palette.mark === null
    return look.truecolor ? (light ? '48;2;226;232;240' : '48;2;30;41;59') : light ? '48;5;254' : '48;5;237'
}

/** Something to copy: a title, the text, and a sentence about it. */
export interface CopyItem {
    title: string
    copy: string
    note: string
}

/** What a teammate, a webhook provider or the user's own browser gets. */
export function shareItems(state: State): CopyItem[] {
    const { info } = state
    const items: CopyItem[] = []
    for (const service of info.services) {
        if (service.publicUrl !== null) {
            items.push({
                title: service.name === '' ? 'Public URL' : `Public URL of ${service.name}`,
                copy: service.publicUrl,
                note: 'Give it to a webhook provider or a client.',
            })
        }
    }
    if (info.kind === 'watch') {
        if (info.peerKey !== null) {
            items.push({
                title: 'The key of this machine',
                copy: info.peerKey,
                note: 'For a teammate who lets in only chosen keys (--allow <pubkey>).',
            })
        }
    } else if (info.peerKey !== null) {
        items.push(
            {
                title: 'Let a teammate call your service',
                copy: `hopwire connect ${info.peerKey} --port 4141`,
                note: 'They run it and send requests to http://127.0.0.1:4141.',
            },
            {
                title: 'Let a teammate watch and replay this traffic',
                copy: `hopwire watch ${info.logKey} --replay-target http://127.0.0.1:3000`,
                note: 'They run it with the address of the service on their machine.',
            }
        )
    }
    if (info.inspectorUrl !== null) {
        items.push({
            title: 'Inspector',
            copy: info.inspectorUrl,
            note: 'Every request in your browser, to read, edit and replay. Keep the address to yourself.',
        })
    }
    return items
}

/** A list of things to copy, the picked one with a bar; under it what does not fit a list. */
function copyList(
    ui: Ui,
    items: readonly CopyItem[],
    cursor: number,
    hit: string,
    width: number,
    below: string[]
): Line[] {
    const { look } = ui
    const lines: Line[] = [{ text: '' }]
    items.forEach((item, index) => {
        const current = index === cursor
        const command = `${current ? paint(look, '▌', look.palette.green) : ' '} ${fit(paint(look, item.copy, look.palette.cyan), width - 2)}`
        lines.push({ text: ` ${bold(look, item.title)}` })
        lines.push({
            text: current ? onBackground(command, highlight(look)) : command,
            hits: hitLine(`${hit}:${index}`, width),
        })
        for (const part of wrap(item.note, Math.max(width - 4, 20))) {
            lines.push({ text: `  ${muted(look, part)}` })
        }
        lines.push({ text: '' })
    })
    for (const text of below) {
        lines.push({ text })
    }
    return lines
}

export function shareLines(state: State, ui: Ui, width: number, height: number): Line[] {
    const { look } = ui
    const { info } = state
    const below: string[] = []
    if (info.kind !== 'watch' && info.peerKey === null) {
        for (const part of wrap(
            'This tunnel is not shared with teammates. Start it with --share and their commands appear here.',
            Math.max(width - 4, 20)
        )) {
            below.push(` ${muted(look, part)}`)
        }
    }
    for (const fact of state.facts.facts) {
        if (fact.label === 'Notice') {
            wrap(fact.value, Math.max(width - 4, 20)).forEach((part, index) => {
                below.push(` ${index === 0 ? paint(look, '!', look.palette.warn, true) : ' '} ${muted(look, part)}`)
            })
        }
    }
    return copyList(ui, shareItems(state), state.cursor.share, 'share', width, below).slice(0, height)
}

export interface Tool {
    title: string
    what: string
    command: string
}

/** Where a tool sends requests: the local service of the tunnel. */
function serviceOrigin(state: State): string {
    const { info } = state
    return (
        info.services[0]?.target ??
        state.facts.fact('Forwarding')?.split(' -> ')[1] ??
        info.replayTarget ??
        'http://127.0.0.1:3000'
    )
}

/** What else Hopwire does with the recorded traffic, each with its command filled in for this tunnel. */
export function tools(state: State): Tool[] {
    const target = serviceOrigin(state)
    const args = state.extraArgs
    // A test webhook goes to the entry point, so this tunnel records it; the path is the handler's, an example here
    const entry = state.info.services[0]?.url ?? target
    return [
        {
            title: 'Send a test webhook',
            what: 'Sends a Stripe, GitHub or Shopify sample through this tunnel',
            command: `hopwire send stripe invoice.paid --target ${entry}/webhooks/stripe`,
        },
        {
            title: 'Fix a failed request',
            what: 'Replays it after every file change until it passes',
            command: `hopwire fix${args}`,
        },
        {
            title: 'Snapshot',
            what: 'Writes the recorded requests to a file',
            command: `hopwire snapshot hooks.snapshot.json${args}`,
        },
        {
            title: 'Verify',
            what: 'Sends a snapshot to your service and compares the answers (CI)',
            command: `hopwire verify hooks.snapshot.json --target ${target}`,
        },
        {
            title: 'Chaos',
            what: 'Delivers webhooks twice, out of order and badly signed',
            command: `hopwire chaos hooks.snapshot.json --target ${target}`,
        },
        {
            title: 'Coding agent',
            what: 'Lets your coding agent read and replay this traffic',
            command: 'claude mcp add hopwire -- hopwire mcp',
        },
        {
            title: 'Agent skill',
            what: 'Tells your coding agent when to use these tools',
            command: 'hopwire skill install',
        },
    ]
}

export function toolsLines(state: State, ui: Ui, width: number, height: number): Line[] {
    const { look } = ui
    const list = tools(state)
    const lines: Line[] = [{ text: '' }]
    list.forEach((tool, index) => {
        const current = index === state.cursor.tools
        const text = `${current ? paint(look, '▌', look.palette.green) : ' '} ${fit(current ? bold(look, tool.title) : tool.title, 24)}${muted(look, tool.what)}`
        lines.push({
            text: current ? onBackground(fit(text, width), highlight(look)) : text,
            hits: hitLine(`tools:${index}`, width),
        })
    })
    const picked = list[state.cursor.tools]
    if (picked !== undefined) {
        lines.push(
            { text: '' },
            {
                text: `  ${paint(look, picked.command, look.palette.cyan)}`,
                hits: hitLine(`tools:${state.cursor.tools}`, width),
            },
            { text: `  ${muted(look, 'enter copies the command; run it in a second terminal while this tunnel runs')}` }
        )
    }
    return lines.slice(0, height)
}

/** The facts of the start, a line each, and what happened since, the newest first. */
export function statusContent(state: State, ui: Ui, width: number): string[] {
    const { look } = ui
    const { palette } = look
    const lines: string[] = ['']
    const room = Math.max(width - 16, 20)
    for (const fact of state.facts.facts) {
        wrap(fact.value, room).forEach((part, index) => {
            const label =
                index === 0
                    ? paint(look, fit(fact.label, 13), fact.warning ? palette.warn : null, true)
                    : ' '.repeat(13)
            lines.push(` ${label} ${part}`)
        })
    }
    // Who is in right now; the list of what happened below only has the comings and goings
    if (state.info.kind !== 'watch' && state.info.peerKey !== null) {
        const here = state.facts.teammatesNow
        lines.push('', ` ${bold(look, 'Connected now')}`)
        if (here.length === 0) {
            lines.push(` ${muted(look, 'No teammate is watching or connected.')}`)
        }
        for (const teammate of here) {
            const what = [
                ...(teammate.watching ? ['watching the log'] : []),
                ...(teammate.connected ? ['connected to the service'] : []),
            ].join(', ')
            lines.push(` ${paint(look, '●', palette.cyan)} ${fit(teammate.key, 15)}${what}`)
        }
    }
    lines.push('', ` ${bold(look, 'Since the start')}`)
    if (state.facts.happenings.length === 0) {
        lines.push(` ${muted(look, 'Nothing but requests.')}`)
    }
    for (const happening of [...state.facts.happenings].reverse()) {
        const text = `${happening.label === '' ? '' : `${happening.label}: `}${happening.text}`
        wrap(text, Math.max(width - 12, 20)).forEach((part, index) => {
            const time = index === 0 ? muted(look, clock(happening.at)) : ' '.repeat(8)
            lines.push(` ${time}  ${happening.problem ? paint(look, part, palette.err) : part}`)
        })
    }
    return lines
}

/** The keys of every view, the mouse, and where to read more. */
export function helpContent(ui: Ui): string[] {
    const { look } = ui
    const key = (keys: string, what: string): string => `   ${fit(bold(look, keys), 16)}${what}`
    return [
        '',
        ` ${bold(look, 'Everywhere')}`,
        key('1 2 3 4 5 ?', 'Requests, Share, Tools, Status, Settings, Help'),
        key('← →', 'the tab before and after'),
        key('q', 'stop the tunnel and quit'),
        '',
        ` ${bold(look, 'Requests')}`,
        key('↑ ↓', 'pick a request; the list stands still while one is picked'),
        key('enter', 'open the picked request'),
        key('space', 'what can be done with it: replay, fix, copy as curl, inspector'),
        key('/', 'filter by text: path, status, provider'),
        key('e', 'failed requests only'),
        key('n', 'the next failed request, from the picked one on'),
        key('g, end, esc', 'follow the newest request again'),
        key('r  y  i  f', 'replay, copy as curl, open in the inspector, fix'),
        key('o  c', 'open the inspector, copy the public URL'),
        '',
        ` ${bold(look, 'A request')}`,
        key('tab', 'the next section: Request, Response, Messages, Logs'),
        key('↑ ↓', 'scroll; page up and page down for more'),
        key('esc', 'back to the list'),
        '',
        ` ${bold(look, 'Settings')}`,
        key('enter', 'change the picked setting: for this run, or saved to hopwire.yaml'),
        key('s  u', 'save the settings that run to hopwire.yaml, undo the last change'),
        '',
        ` ${bold(look, 'Mouse')}`,
        `   ${'Click a tab, a request, a key in the last line or an address. The wheel scrolls.'}`,
        `   ${muted(look, 'To select text hold Option (iTerm, Apple Terminal) or Shift (most others) while you drag.')}`,
        '',
        ` ${bold(look, 'More')}`,
        `   ${muted(look, 'Guides')}  ${paint(look, DOCS_URL, look.palette.cyan)}`,
        `   ${muted(look, 'Commands')}  hopwire help`,
        `   ${muted(look, 'Lines instead of this view')}  --plain`,
    ]
}

/** A long text of lines, scrolled. */
export function scrolled(content: string[], scroll: number, height: number): { lines: Line[]; scroll: number } {
    const at = Math.min(Math.max(scroll, 0), Math.max(content.length - height, 0))
    return { lines: content.slice(at, at + height).map((text) => ({ text })), scroll: at }
}
