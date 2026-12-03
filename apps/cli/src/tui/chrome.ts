import { paint, type TerminalLook, type Tone } from '../terminal.js'
import { shortKey } from '../output.js'
import type { Hit, Line } from './screen.js'
import { TAB_KEYS, TAB_TITLES, listWindow, tabsOf, target, type State, type Ui } from './state.js'
import { clip, sides, width as widthOf } from './text.js'

/**
 * What stands around every tab: the two lines of the header (what runs, and the navigation), and the two lines of
 * the footer (what is going on, and the keys of the view that is shown).
 */

const DOT = '●'

export const muted = (look: TerminalLook, text: string): string => paint(look, text, look.palette.muted)
export const bold = (look: TerminalLook, text: string): string => paint(look, text, null, true)

/** A line across the window. */
export function rule(look: TerminalLook, width: number): Line {
    return { text: muted(look, '─'.repeat(width)) }
}

/** Pieces of a line one after the other, each with what a click on it does. */
export class LineBuilder {
    private text = ''
    private columns = 0
    private readonly hits: Hit[] = []

    add(text: string, hit?: string): this {
        const columns = widthOf(text)
        if (hit !== undefined && columns > 0) {
            this.hits.push({ from: this.columns, to: this.columns + columns, id: hit })
        }
        this.text += text
        this.columns += columns
        return this
    }

    get width(): number {
        return this.columns
    }

    line(): Line {
        return { text: this.text, hits: this.hits }
    }
}

/** What runs, in a few words: the entry point and where it leads, or the log that is watched. */
function running(state: State, look: TerminalLook): LineBuilder {
    const { info } = state
    const line = new LineBuilder()
    line.add(`${paint(look, DOT, look.palette.green)} ${bold(look, 'hopwire')}  `)
    if (info.kind === 'watch') {
        line.add(`watching ${shortKey(info.logKey)}`)
        line.add(
            muted(look, info.replayTarget === null ? '  no replay target' : `  replays go to ${info.replayTarget}`)
        )
    } else if (info.services.length === 1) {
        const [service] = info.services
        const target = service?.target ?? state.facts.fact('Forwarding')?.split(' -> ')[1] ?? ''
        line.add(service?.url ?? '', `copy:${service?.url ?? ''}`)
        line.add(muted(look, ` → ${target.replace(/^https?:\/\//, '')}`))
    } else {
        line.add(`${info.services.length} services`)
    }
    if (info.publicUrl !== null) {
        line.add('   ').add(paint(look, info.publicUrl, look.palette.cyan), `open:${info.publicUrl}`)
    }
    return line
}

/** The states of the tunnel as dots with a word each. */
function states(state: State, look: TerminalLook): string {
    const { palette } = look
    const parts: string[] = []
    const dot = (tone: Tone, word: string): void => {
        parts.push(`${paint(look, DOT, tone)} ${word}`)
    }
    if (state.facts.edge !== null) {
        if (state.facts.edge) {
            dot(palette.blue, 'public')
        } else {
            dot(palette.err, paint(look, 'edge offline', palette.err))
        }
    }
    if (state.info.kind !== 'watch' && state.info.peerKey !== null) {
        const count = state.facts.teammateCount
        dot(palette.cyan, count === 1 ? '1 teammate' : `${count} teammates`)
    }
    if (state.info.agent) {
        dot(palette.green, 'agent')
    }
    return parts.join('  ')
}

/** The first line: what runs on the left, its states on the right. */
export function headerLine(state: State, ui: Ui, width: number): Line {
    const left = running(state, ui.look).line()
    return { text: sides(left.text, states(state, ui.look), width), hits: left.hits }
}

/** The navigation: every tab by its key and name, the current one set apart. */
export function tabBar(state: State, ui: Ui): Line {
    const { look } = ui
    const line = new LineBuilder().add('  ')
    for (const tab of tabsOf(state)) {
        const current = tab === state.tab
        const problem = tab === 'status' && state.facts.unseenProblems > 0
        const label = `${TAB_KEYS[tab]} ${TAB_TITLES[tab]}`
        line.add(
            current
                ? `\u001b[4m${paint(look, label, look.palette.green, true)}\u001b[0m`
                : `${muted(look, TAB_KEYS[tab])} ${TAB_TITLES[tab]}`,
            `tab:${tab}`
        )
        line.add(problem ? ` ${paint(look, DOT, look.palette.warn)}  ` : '    ')
    }
    return line.line()
}

/** How long a line about something that just happened stays in the footer. */
export const FLASH_MS = 6000

/** At most one hint, chosen by what just happened. */
function hint(state: State, ui: Ui): string | null {
    const { look } = ui
    if (state.facts.edge === false) {
        return paint(look, 'The edge connection is lost; reconnecting', look.palette.warn)
    }
    const newest = state.traffic.entries.findLast((entry) => entry.exchange.source !== 'replay')
    if (newest !== undefined && state.tab === 'requests') {
        const check = ui.signature(newest)
        if (check?.result === 'invalid') {
            return paint(look, `Wrong ${check.provider} signature: check ${check.variable}`, look.palette.warn)
        }
        if (newest.exchange.response.status >= 500 && !state.used.has('actions')) {
            return `${bold(look, 'space')} ${muted(look, 'replay or fix the failed request')}`
        }
    }
    if (state.info.kind !== 'watch' && state.info.peerKey !== null && !state.used.has('share')) {
        return `${bold(look, '2')} ${muted(look, 'Share has the keys for your teammate')}`
    }
    return null
}

/** The line above the keys: what came in on the left; on the right what just happened, or one hint. */
export function statusLine(state: State, ui: Ui, width: number, bodyHeight: number): Line {
    const { look } = ui
    const { palette } = look
    if (state.typing) {
        return {
            text: ` ${bold(look, '/')} ${state.filter}${paint(look, '▏', palette.green)}  ${muted(look, 'enter keeps the filter · esc clears it')}`,
        }
    }
    const { traffic } = state
    const parts = [traffic.requests === 1 ? '1 request' : `${traffic.requests} requests`]
    if (traffic.failed > 0) {
        parts.push(paint(look, `${traffic.failed} failed`, palette.warn))
    }
    if (state.tab === 'requests' && state.detail === null) {
        const { shown, below } = listWindow(state, bodyHeight)
        if (state.filter.trim() !== '' || state.failedOnly) {
            const what = [
                ...(state.failedOnly ? ['failed only'] : []),
                ...(state.filter.trim() !== '' ? [`"${state.filter.trim()}"`] : []),
            ].join(', ')
            parts.push(paint(look, `filter ${what}: ${shown.length} shown`, palette.info))
        }
        if (below > 0) {
            parts.push(paint(look, `${below} newer below, end follows them`, palette.green))
        }
    }
    const left = ` ${parts.join(muted(look, ' · '))}`
    const flash =
        state.flash !== null && ui.now() - state.flash.at < FLASH_MS
            ? `${paint(look, '›', state.flash.problem ? palette.err : palette.green, true)} ${state.flash.problem ? paint(look, state.flash.text, palette.err) : state.flash.text}`
            : null
    const right = state.stopping
        ? muted(look, 'Stopping…')
        : state.restarting
          ? paint(look, 'Restarting the tunnel…', palette.info)
          : (flash ?? hint(state, ui) ?? '')
    // What just happened matters more than the counts: it gets the room it needs
    const rightWidth = Math.min(widthOf(right), Math.max(width - 12, 0))
    return { text: sides(left, `${clip(right, rightWidth)} `, width) }
}

/** The keys of the view that is shown: [key, what it does, the key a click on it presses]. */
export function keysOf(state: State): Array<[string, string, string]> {
    if (state.typing) {
        return [
            ['enter', 'keep', 'enter'],
            ['esc', 'clear', 'esc'],
        ]
    }
    if (state.menu !== null) {
        return [
            ['↑↓', 'select', 'down'],
            ['enter', 'run', 'enter'],
            ['esc', 'close', 'esc'],
        ]
    }
    const quit: [string, string, string] = ['q', 'quit', 'q']
    switch (state.tab) {
        case 'requests':
            if (state.detail !== null) {
                return [
                    ['tab', 'next section', 'tab'],
                    ['↑↓', 'scroll', 'down'],
                    ['space', 'actions', 'space'],
                    ['r', 'replay', 'r'],
                    ['esc', 'back', 'esc'],
                    quit,
                ]
            }
            return [
                ['↑↓', 'select', 'up'],
                ['enter', 'open', 'enter'],
                ['space', 'actions', 'space'],
                ['/', 'filter', '/'],
                ['e', state.failedOnly ? 'show all' : 'failed only', 'e'],
                ...(state.traffic.failed > 0 ? ([['n', 'next failed', 'n']] as Array<[string, string, string]>) : []),
                ...(state.selected !== null || state.top !== null
                    ? ([['g', 'newest', 'g']] as Array<[string, string, string]>)
                    : []),
                quit,
            ]
        case 'share':
        case 'tools':
            return [['↑↓', 'select', 'down'], ['enter', 'copy', 'enter'], quit]
        case 'settings':
            if (state.settings?.box != null) {
                return [
                    ['↑↓', 'select', 'down'],
                    ['enter', 'choose', 'enter'],
                    ['esc', 'cancel', 'esc'],
                ]
            }
            return [
                ['↑↓', 'select', 'down'],
                ['enter', 'change', 'enter'],
                ['s', `save to ${state.settings?.access.file.shown ?? 'hopwire.yaml'}`, 's'],
                ...(state.settings !== null && state.settings.history.length > 0
                    ? ([['u', 'undo', 'u']] as Array<[string, string, string]>)
                    : []),
                quit,
            ]
        default:
            return [['↑↓', 'scroll', 'down'], quit]
    }
}

/** The last line: the keys, each of them clickable. */
export function keysLine(state: State, ui: Ui): Line {
    const { look } = ui
    const line = new LineBuilder().add(' ')
    for (const [key, what, press] of keysOf(state)) {
        line.add(`${bold(look, key)} ${muted(look, what)}`, `key:${press}`).add('   ')
    }
    return line.line()
}

/** Whether a request is the target of the keys, for the views that name it. */
export function targetTitle(state: State): string | null {
    const entry = target(state)
    return entry === null ? null : `${entry.exchange.request.method} ${entry.exchange.request.path}`
}
