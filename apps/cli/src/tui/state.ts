import type { SignatureCheck } from '../signature.js'
import type { TerminalLook } from '../terminal.js'
import { recogniseWebhook } from '../webhook.js'
import type { Entry, Facts, Traffic, TunnelInfo } from './model.js'
import type { Hit, Line } from './screen.js'
import type { SettingsState } from './settings.js'

/** The tabs of the navigation, in the order of the bar. */
export const TABS = ['requests', 'share', 'tools', 'status', 'settings', 'help'] as const
export type Tab = (typeof TABS)[number]

export const TAB_TITLES: Record<Tab, string> = {
    requests: 'Requests',
    share: 'Share',
    tools: 'Tools',
    status: 'Status',
    settings: 'Settings',
    help: 'Help',
}

/** The key of a tab: its number, and ? for the help. */
export const TAB_KEYS: Record<Tab, string> = {
    requests: '1',
    share: '2',
    tools: '3',
    status: '4',
    settings: '5',
    help: '?',
}

/** The tabs this tunnel has: Settings only where there is something to change (http and up). */
export function tabsOf(state: State): Tab[] {
    return TABS.filter((tab) => tab !== 'settings' || state.settings !== null)
}

export type Section = 'request' | 'response' | 'messages' | 'logs'

/** One request, opened. */
export interface Detail {
    id: string
    section: Section
    scroll: number
    /** The messages of a WebSocket as lines; null until the inspector answered */
    messages: string[] | null
    /** The log entries written during the request as lines; null until the inspector answered */
    logs: string[] | null
    /** The lines of the section that is shown, kept until the section or the width changes */
    content: { key: string; lines: string[] } | null
}

export interface Flash {
    text: string
    problem: boolean
    at: number
}

export interface State {
    version: string
    info: TunnelInfo
    facts: Facts
    traffic: Traffic
    tab: Tab
    /** Text the list is filtered by; empty shows everything */
    filter: string
    /** The filter is being typed: keys go into it */
    typing: boolean
    failedOnly: boolean
    /** Id of the picked exchange; null follows the newest */
    selected: string | null
    /** First row of the list that is shown; null keeps the newest in view */
    top: number | null
    detail: Detail | null
    /** The actions menu is open, at this entry */
    menu: number | null
    cursor: { share: number; tools: number }
    /** The Settings tab; null for a tunnel that has none (hopwire watch) */
    settings: SettingsState | null
    /** The tunnel is being restarted with changed settings */
    restarting: boolean
    scroll: { status: number; help: number }
    flash: Flash | null
    stopping: boolean
    /** What the user has used, so a hint about it is not shown again */
    used: Set<string>
    /** Ids of failed requests whose replay passed in this run: their rows are marked, and the recap counts them */
    fixed: Set<string>
    /** Providers whose first webhook of this run was announced */
    providers: Set<string>
    /** When the view opened, for the recap */
    startedAt: number
    /** Options a command copied for a second terminal needs to reach this tunnel (--data-dir) */
    extraArgs: string
}

/** What a module of the view draws with. */
export interface Ui {
    look: TerminalLook
    /** A row of the list for an exchange, `width` columns wide */
    row: (entry: Entry, width: number) => string
    signature: (entry: Entry) => SignatureCheck | null
    now: () => number
}

/** A tab or a view as lines for a given size. */
export type Render = (state: State, ui: Ui, width: number, height: number) => Line[]

/** A hit over a whole line. */
export function hitLine(id: string, width: number): Hit[] {
    return [{ from: 0, to: width, id }]
}

const haystacks = new WeakMap<Entry, string>()

/** What the filter is matched against: method, path, status, source, service and the webhook's name. */
function haystack(entry: Entry): string {
    let text = haystacks.get(entry)
    if (text === undefined) {
        const { exchange } = entry
        const webhook = recogniseWebhook(exchange)
        text = [
            exchange.request.method,
            exchange.request.path,
            String(exchange.response.status),
            exchange.source,
            entry.label.trim(),
            webhook?.provider ?? '',
            webhook?.event ?? '',
        ]
            .join(' ')
            .toLowerCase()
        haystacks.set(entry, text)
    }
    return text
}

/** The entries the list shows: all of them, or those the filter keeps. */
export function visible(state: State): Entry[] {
    const needle = state.filter.trim().toLowerCase()
    if (needle === '' && !state.failedOnly) {
        return state.traffic.entries
    }
    return state.traffic.entries.filter(
        (entry) =>
            (!state.failedOnly || entry.exchange.response.status >= 400) &&
            (needle === '' || haystack(entry).includes(needle))
    )
}

/** The exchange the keys act on: the picked one, else the newest that is not itself a replay. */
export function target(state: State): Entry | null {
    if (state.detail !== null) {
        return state.traffic.find(state.detail.id)
    }
    const shown = visible(state)
    if (state.selected !== null) {
        return shown.find((entry) => entry.exchange.id === state.selected) ?? null
    }
    for (let index = shown.length - 1; index >= 0; index -= 1) {
        const entry = shown[index]
        if (entry !== undefined && entry.exchange.source !== 'replay') {
            return entry
        }
    }
    return shown[shown.length - 1] ?? null
}

/** The window of the list: which row is first, which is picked, and how many newer rows are below it. */
export function listWindow(
    state: State,
    height: number
): { shown: Entry[]; top: number; picked: number; below: number } {
    const shown = visible(state)
    const last = Math.max(shown.length - height, 0)
    const picked = state.selected === null ? -1 : shown.findIndex((entry) => entry.exchange.id === state.selected)
    let top = state.top === null ? last : Math.min(Math.max(state.top, 0), last)
    if (picked >= 0) {
        top = picked < top ? picked : picked >= top + height ? picked - height + 1 : top
    }
    return { shown, top, picked, below: Math.max(shown.length - (top + height), 0) }
}

/** The sections a request has: Messages for a WebSocket, Logs when a log file is followed. */
export function sectionsOf(state: State, entry: Entry): Section[] {
    return [
        'request',
        'response',
        ...(entry.exchange.response.status === 101 ? (['messages'] as const) : []),
        ...(state.facts.fact('Logs') !== null ? (['logs'] as const) : []),
    ]
}

/** Whether list and request stand side by side: only in a wide window. */
export function isSplit(width: number): boolean {
    return width >= 140
}
