import type { CapturedExchange, LogEntriesPage, WsMessagesPage } from '@hopwire/protocol'
import { curlCommand } from '../curl.js'
import { printable } from '../output.js'
import { formatDuration, paint } from '../terminal.js'
import { recogniseWebhook } from '../webhook.js'
import { FLASH_MS, headerLine, keysLine, rule, statusLine, tabBar } from './chrome.js'
import { parseInput, type InputEvent } from './input.js'
import { Traffic, type Facts, type TunnelInfo } from './model.js'
import { menuItems, requestsLines, type MenuItem } from './requests.js'
import type { Line, Screen } from './screen.js'
import {
    TAB_KEYS,
    listWindow,
    sectionsOf,
    tabsOf,
    target,
    type Section,
    type State,
    type Tab,
    type Ui,
} from './state.js'
import {
    invalidAuth,
    invalidValue,
    isOn,
    settingKind,
    settingValue,
    unavailable,
    withSetting,
    type SettingId,
    type SettingsAccess,
    type TunnelSettings,
} from '../settings.js'
import {
    boxChoices,
    boxFields,
    settingName,
    settingRows,
    settingsLines,
    shownValue,
    type BoxChoice,
} from './settings.js'
import { helpContent, scrolled, shareItems, shareLines, statusContent, tools, toolsLines } from './tabs.js'

/**
 * The full-screen view of a running tunnel: it keeps the state, turns keys and clicks into changes of it, and hands
 * the screen a frame whenever something changed. Each tab draws itself (requests.ts, tabs.ts); this is what they
 * share.
 */

/** What the view does outside the terminal. */
export interface AppActions {
    openBrowser: (url: string) => boolean
    copy: (text: string) => Promise<'copied' | 'terminal'>
    /** Sends an exchange again through the inspector; resolves with the reason when it could not */
    replay: (inspectorUrl: string, exchange: CapturedExchange) => Promise<string | null>
    /** Reads JSON from the inspector of this run; rejects when it does not answer */
    fetchJson: (url: string) => Promise<unknown>
    /** Stops the process as Ctrl+C would */
    interrupt: () => void
    /**
     * Restarts the tunnel with these settings; resolves with what runs afterwards, and with the sentence of the
     * failure when the tunnel had to be started again as it was. Undefined for a tunnel without settings
     */
    applySettings?: (
        settings: TunnelSettings
    ) => Promise<{ info: TunnelInfo; access: SettingsAccess | null; problem: string | null }>
}

export interface AppOptions {
    version: string
    info: TunnelInfo
    facts: Facts
    ui: Ui
    actions: AppActions
    /** Options a copied command needs to reach this tunnel */
    extraArgs?: string
    /** What the Settings tab changes; null or left out for a tunnel without settings */
    settings?: SettingsAccess | null
}

/** Rows of the window that are not the tab: two of the header, two rules, two of the footer. */
const CHROME_ROWS = 6

/** Rows the wheel moves. */
const WHEEL = 3

export class App {
    readonly state: State
    private readonly ui: Ui
    private readonly actions: AppActions
    private pending: NodeJS.Timeout | null = null
    private flashTimer: NodeJS.Timeout | null = null

    constructor(
        private readonly screen: Screen,
        options: AppOptions
    ) {
        this.ui = options.ui
        this.actions = options.actions
        this.state = {
            version: options.version,
            info: options.info,
            facts: options.facts,
            traffic: new Traffic(),
            tab: 'requests',
            filter: '',
            typing: false,
            failedOnly: false,
            selected: null,
            top: null,
            detail: null,
            menu: null,
            cursor: { share: 0, tools: 0 },
            settings:
                options.settings == null || options.actions.applySettings === undefined
                    ? null
                    : {
                          access: options.settings,
                          atStart: options.settings.current,
                          history: [],
                          cursor: 0,
                          top: 0,
                          problem: null,
                          box: null,
                      },
            restarting: false,
            scroll: { status: 0, help: 0 },
            flash: null,
            stopping: false,
            used: new Set(),
            fixed: new Set(),
            providers: new Set(),
            startedAt: options.ui.now(),
            extraArgs: options.extraArgs ?? '',
        }
    }

    /** Rows the tab has. */
    private get bodyHeight(): number {
        return Math.max(this.screen.height - CHROME_ROWS, 1)
    }

    /** The whole window as lines. */
    frame(): Line[] {
        const { state, ui } = this
        const { width } = this.screen
        const height = this.bodyHeight
        // While a row is picked or the list was scrolled, the list stands where it is
        if (state.selected !== null || state.top !== null) {
            state.top = listWindow(state, height).top
        }
        let body: Line[]
        switch (state.tab) {
            case 'requests':
                body = requestsLines(state, ui, width, height)
                break
            case 'share':
                body = shareLines(state, ui, width, height)
                break
            case 'tools':
                body = toolsLines(state, ui, width, height)
                break
            case 'status': {
                const shown = scrolled(statusContent(state, ui, width), state.scroll.status, height)
                state.scroll.status = shown.scroll
                body = shown.lines
                break
            }
            case 'settings':
                body = settingsLines(state, ui, width, height)
                break
            case 'help': {
                const shown = scrolled(helpContent(ui), state.scroll.help, height)
                state.scroll.help = shown.scroll
                body = shown.lines
                break
            }
        }
        const filled = Array.from({ length: height }, (_, row) => body[row] ?? { text: '' })
        return [
            headerLine(state, ui, width),
            tabBar(state, ui),
            rule(ui.look, width),
            ...filled,
            rule(ui.look, width),
            statusLine(state, ui, width, height),
            keysLine(state, ui),
        ]
    }

    /** Draws now. */
    draw(): void {
        if (this.pending !== null) {
            clearTimeout(this.pending)
            this.pending = null
        }
        this.screen.draw(this.frame())
    }

    /** Draws soon: many changes in one moment become one frame. */
    invalidate(): void {
        if (this.pending === null) {
            this.pending = setTimeout(() => {
                this.pending = null
                this.screen.draw(this.frame())
            }, 16)
            this.pending.unref()
        }
    }

    /** One exchange of the tunnel. */
    exchange(exchange: CapturedExchange, label: string): void {
        const { state } = this
        const original =
            exchange.source === 'replay' && exchange.replayOf !== undefined
                ? state.traffic.find(exchange.replayOf)
                : null
        const removed = state.traffic.add(exchange, label)
        if (removed.length > 0) {
            if (state.top !== null) {
                state.top = Math.max(state.top - removed.length, 0)
            }
            if (removed.some((entry) => entry.exchange.id === state.selected)) {
                state.selected = null
            }
            if (removed.some((entry) => entry.exchange.id === state.detail?.id)) {
                state.detail = null
            }
        }
        if (original !== null) {
            const failed = original.exchange.response.status >= 400
            if (failed && exchange.response.status < 400 && !state.fixed.has(original.exchange.id)) {
                // The moment the work was for: the failed request passes
                state.fixed.add(original.exchange.id)
                const tries = state.traffic.entries.filter(
                    (entry) => entry.exchange.replayOf === original.exchange.id
                ).length
                this.flash(fixedNote(original.exchange, exchange, tries))
            } else {
                this.flash(replayNote(original.exchange, exchange))
            }
        } else if (exchange.source !== 'replay') {
            const webhook = recogniseWebhook(exchange)
            if (webhook !== null && !state.providers.has(webhook.provider)) {
                state.providers.add(webhook.provider)
                this.flash(
                    `First ${providerName(webhook.provider)} webhook of this run${webhook.event === null ? '' : `: ${printable(webhook.event)}`}`
                )
            }
        }
        this.invalidate()
    }

    /** A line the command printed while the tunnel runs. */
    line(text: string): void {
        for (const happening of this.state.facts.line(text)) {
            this.flash(
                `${happening.label === '' ? '' : `${happening.label}: `}${happening.text}`,
                happening.problem,
                false
            )
        }
        this.invalidate()
    }

    /** A line of standard error while the tunnel runs. */
    problem(text: string): void {
        const happening = this.state.facts.problem(text)
        this.flash(happening.text, true, false)
    }

    /** The process is about to stop. */
    stopping(): void {
        this.state.stopping = true
        this.draw()
    }

    /** What the terminal shows after the view is gone: what ran and what came in. */
    summary(): string[] {
        const { look } = this.ui
        const { traffic, version, fixed, startedAt } = this.state
        const muted = (text: string): string => paint(look, text, look.palette.muted)
        const requests = traffic.requests === 1 ? '1 request' : `${traffic.requests} requests`
        const failed = traffic.failed > 0 ? `, ${traffic.failed} failed` : ''
        const lines = [
            `${paint(look, '●', look.palette.muted)} ${paint(look, 'hopwire', null, true)} ${muted(version)}  stopped after ${requests}${failed}${muted(` · ran ${formatRun(this.ui.now() - startedAt)}`)}`,
        ]
        const recap = runRecap(traffic.entries.map((entry) => entry.exchange))
        const fact = (label: string, text: string): void => {
            lines.push(`  ${muted(label.padEnd(9))}${text}`)
        }
        if (recap.busiest !== null) {
            fact('Busiest', `${printable(recap.busiest.name)} ${muted(`(${recap.busiest.count} requests)`)}`)
        }
        if (recap.slowest !== null) {
            fact('Slowest', `${printable(recap.slowest.name)} ${muted(formatDuration(recap.slowest.durationMs))}`)
        }
        if (fixed.size > 0) {
            fact(
                'Fixed',
                fixed.size === 1
                    ? '1 failed request passed on replay'
                    : `${fixed.size} failed requests passed on replay`
            )
        }
        lines.push(muted('  The traffic is kept: the same command shows it again in the inspector.'))
        return lines
    }

    /** Input of the terminal: keys and the mouse. */
    input(chunk: string): void {
        for (const event of parseInput(chunk)) {
            this.handle(event)
        }
        this.invalidate()
    }

    handle(event: InputEvent): void {
        if (event.type === 'key') {
            this.press(event.key)
        } else if (event.type === 'click') {
            this.click(this.screen.hitAt(event.x, event.y))
        } else {
            this.wheel(event.step)
        }
    }

    private flash(text: string, problem = false, record = true): void {
        this.state.flash = { text, problem, at: this.ui.now() }
        if (record && problem) {
            this.state.facts.problem(text)
        } else if (record) {
            this.state.facts.note(text)
        }
        if (this.flashTimer !== null) {
            clearTimeout(this.flashTimer)
        }
        this.flashTimer = setTimeout(() => this.invalidate(), FLASH_MS + 50)
        this.flashTimer.unref()
        this.invalidate()
    }

    private show(tab: Tab): void {
        const { state } = this
        state.tab = tab
        state.menu = null
        state.typing = false
        if (tab === 'status') {
            state.facts.unseenProblems = 0
        }
        if (tab === 'share') {
            state.used.add('share')
        }
    }

    private click(hit: string | null): void {
        const { state } = this
        if (hit === null) {
            state.menu = null
            return
        }
        const [kind = '', ...rest] = hit.split(':')
        const value = rest.join(':')
        if (kind !== 'menu' && kind !== 'key') {
            state.menu = null
        }
        switch (kind) {
            case 'tab':
                this.show(value as Tab)
                break
            case 'key':
                this.press(value)
                break
            case 'row':
                // A click picks the request; a click on the picked one opens it
                if (state.selected === value || state.detail !== null) {
                    this.open(value)
                } else {
                    this.pick(value)
                }
                break
            case 'section':
                this.section(value as Section)
                break
            case 'menu':
                state.menu = Number(value)
                this.runMenu()
                break
            case 'open':
                if (!this.actions.openBrowser(value)) {
                    this.flash(`Open ${value} in your browser.`)
                }
                break
            case 'copy':
                this.copy(value, value)
                break
            case 'share':
                state.cursor.share = Number(value)
                this.copyShare()
                break
            case 'tools':
                state.cursor.tools = Number(value)
                this.copyTool()
                break
            case 'setting':
                if (state.settings !== null && state.settings.box === null) {
                    state.settings.cursor = Number(value)
                    this.settingsKey('enter')
                }
                break
            case 'field':
                if (state.settings?.box != null) {
                    state.settings.box.focus = Number(value)
                }
                break
            case 'choice':
                if (state.settings?.box != null) {
                    state.settings.box.focus = state.settings.box.fields.length + Number(value)
                    this.boxKey('enter')
                }
                break
            default:
                break
        }
    }

    private wheel(step: -1 | 1): void {
        const { state } = this
        if (state.tab === 'status') {
            state.scroll.status += step * WHEEL
        } else if (state.tab === 'help') {
            state.scroll.help += step * WHEEL
        } else if (state.tab === 'requests' && state.detail !== null) {
            state.detail.scroll += step * WHEEL
        } else if (state.tab === 'requests') {
            this.scrollList(step * WHEEL)
        }
    }

    /** Moves the list without picking a row; at the newest row it follows again. */
    private scrollList(rows: number): void {
        const { state } = this
        const height = this.bodyHeight
        const window = listWindow(state, height)
        const last = Math.max(window.shown.length - height, 0)
        const top = Math.min(Math.max(window.top + rows, 0), last)
        if (window.picked >= 0 && (window.picked < top || window.picked >= top + height)) {
            state.selected = null
        }
        state.top = top >= last && state.selected === null ? null : top
    }

    private press(key: string): void {
        const { state } = this
        if (key === 'ctrl-c') {
            this.quit()
            return
        }
        if (state.typing) {
            this.type(key)
            return
        }
        if (state.menu !== null) {
            this.menuKey(key)
            return
        }
        // A box of the Settings tab takes every key: what is typed into it is text, not a key of the view
        if (state.tab === 'settings' && state.settings?.box != null) {
            this.boxKey(key)
            return
        }
        if (key === 'q') {
            this.quit()
            return
        }
        const tabs = tabsOf(state)
        const tab = tabs.find((name) => TAB_KEYS[name] === key)
        if (tab !== undefined) {
            this.show(tab)
            return
        }
        const inDetail = state.tab === 'requests' && state.detail !== null
        if (!inDetail && (key === 'left' || key === 'right')) {
            const at = tabs.indexOf(state.tab) + (key === 'right' ? 1 : -1)
            this.show(tabs[(at + tabs.length) % tabs.length] ?? 'requests')
            return
        }
        switch (state.tab) {
            case 'requests':
                if (inDetail) {
                    this.detailKey(key)
                } else {
                    this.listKey(key)
                }
                break
            case 'share':
                this.cursorKey(key, 'share', shareItems(state).length, () => this.copyShare())
                break
            case 'tools':
                this.cursorKey(key, 'tools', tools(state).length, () => this.copyTool())
                break
            case 'settings':
                this.settingsKey(key)
                break
            case 'status':
                state.scroll.status += scrollStep(key, this.bodyHeight)
                break
            case 'help':
                state.scroll.help += scrollStep(key, this.bodyHeight)
                break
        }
    }

    /** Keys of the Settings tab while no box is open. */
    private settingsKey(key: string): void {
        const view = this.state.settings
        if (view === null) {
            return
        }
        const settings = view.access.current
        const rows = settingRows(view.access)
        const row = rows[view.cursor]
        if (key === 'up') {
            view.cursor = Math.max(view.cursor - 1, 0)
        } else if (key === 'down') {
            view.cursor = Math.min(view.cursor + 1, rows.length - 1)
        } else if (key === 'pageup' || key === 'home') {
            view.cursor = key === 'home' ? 0 : Math.max(view.cursor - 5, 0)
        } else if (key === 'pagedown' || key === 'end') {
            view.cursor = key === 'end' ? rows.length - 1 : Math.min(view.cursor + 5, rows.length - 1)
        } else if ((key === 'enter' || key === 'space') && row !== undefined) {
            // What is on can always be turned off; what needs something else says so
            const reason = isOn(settings, row.id) ? null : unavailable(settings, row.id)
            if (this.state.restarting) {
                this.flash('The tunnel is restarting; one change at a time.', true, false)
            } else if (reason !== null) {
                this.flash(`${row.label.trim()}: ${reason}.`, true, false)
            } else {
                this.openBox(row.id)
            }
        } else if (key === 's') {
            this.save()
        } else if (key === 'u') {
            const before = view.history.pop()
            if (before === undefined) {
                this.flash('Nothing was changed in this run.', true, false)
            } else {
                this.change(before, false, 'The last change is undone', false, false)
            }
        }
    }

    private openBox(id: SettingId): void {
        const view = this.state.settings
        if (view === null) {
            return
        }
        const box = {
            id,
            fields: boxFields(view.access.current, id),
            focus: 0,
            problem: null,
            note: null as string | null,
        }
        view.box = box
        if (settingKind(id) === 'auth') {
            // A saved password stands in the file as text: whether Git would take the file along is said here
            const { shown } = view.access.file
            void view.access.ignored().then((ignored) => {
                box.note =
                    ignored === false
                        ? `Saved, the password stands in ${shown} as text, and Git does not ignore ${shown} here: it would be committed with it.`
                        : `Saved, the password stands in ${shown} as text${ignored === true ? '; Git ignores that file here' : ''}.`
                this.invalidate()
            })
        }
    }

    /** Keys while a box of the Settings tab is open: typing into its fields, moving, choosing. */
    private boxKey(key: string): void {
        const view = this.state.settings
        const box = view?.box
        if (view == null || box == null) {
            return
        }
        const choices = boxChoices(view.access, box.id)
        const last = box.fields.length + choices.length - 1
        const field = box.fields[box.focus]
        if (key === 'esc') {
            view.box = null
        } else if (key === 'up' || key === 'shift-tab') {
            box.focus = Math.max(box.focus - 1, 0)
        } else if (key === 'down' || key === 'tab') {
            box.focus = Math.min(box.focus + 1, last)
        } else if (field !== undefined) {
            // In a field: what is typed is its text, q and the digits included
            if (key === 'enter') {
                box.focus += 1
            } else if (key === 'backspace') {
                field.value = [...field.value].slice(0, -1).join('')
                box.problem = null
            } else if (key === 'space') {
                field.value += ' '
            } else if ([...key].length === 1) {
                field.value += key
                box.problem = null
            }
        } else if (key === 'enter') {
            const choice = choices[box.focus - box.fields.length]
            if (choice !== undefined) {
                this.choose(choice)
            }
        } else if (key === 'q') {
            view.box = null
        }
    }

    /** Takes a choice of the box: checks what was typed, then changes the setting. */
    private choose(choice: BoxChoice): void {
        const view = this.state.settings
        const box = view?.box
        if (view == null || box == null) {
            return
        }
        const { id } = box
        const settings = view.access.current
        if (choice.action === 'cancel') {
            view.box = null
            return
        }
        const kind = settingKind(id)
        const typed = (box.fields[0]?.value ?? '').trim()
        let next: TunnelSettings
        if (kind === 'switch') {
            next = withSetting(settings, id, !isOn(settings, id))
        } else if (choice.action === 'off') {
            next = withSetting(settings, id, null)
        } else if (kind === 'list') {
            const list = settingValue(settings, id)
            const entries = Array.isArray(list) ? list : []
            if (choice.action === 'remove') {
                next = withSetting(
                    settings,
                    id,
                    entries.filter((_, index) => index !== choice.remove)
                )
            } else {
                box.problem = invalidValue(settings, id, typed)
                if (box.problem !== null) {
                    box.focus = 0
                    return
                }
                next = withSetting(settings, id, [...entries, typed])
            }
        } else if (kind === 'auth') {
            const user = typed
            const password = box.fields[1]?.value ?? ''
            box.problem = invalidAuth(user, password)
            if (box.problem !== null) {
                box.focus = user === '' ? 0 : 1
                return
            }
            next = withSetting(settings, id, `${user}:${password}`)
        } else {
            box.problem = invalidValue(settings, id, typed)
            if (box.problem !== null) {
                box.focus = 0
                return
            }
            next = withSetting(settings, id, typed)
        }
        const name = settingName(view.access, id)
        view.box = null
        // The line about it never holds a password: shownValue names the user only
        this.change(next, choice.save, `${name}: ${shownValue(next, id)}`)
    }

    /** Restarts the tunnel with changed settings, and saves them when asked. */
    private change(next: TunnelSettings, save: boolean, done: string, remember = true, forRun = true): void {
        const { state } = this
        const view = state.settings
        const apply = this.actions.applySettings
        if (view === null || apply === undefined || state.restarting) {
            return
        }
        const before = view.access.current
        view.problem = null
        state.restarting = true
        this.invalidate()
        void apply(next).then(
            ({ info, access, problem }) => {
                state.restarting = false
                state.info = info
                if (access !== null) {
                    // What the file is, and whether it exists, is known here; a restart does not change it
                    view.access = { ...access, file: view.access.file, save: access.save }
                }
                if (problem !== null) {
                    view.problem = problem
                    this.flash(`Not changed: ${problem}`, true)
                } else {
                    if (remember) {
                        view.history.push(before)
                    }
                    this.flash(`${done}${save || !forRun ? '' : ' for this run'}.`)
                    if (save) {
                        this.save()
                    }
                }
            },
            (error: unknown) => {
                state.restarting = false
                this.flash(error instanceof Error ? error.message : 'The tunnel could not be started again.', true)
            }
        )
    }

    /** Writes the settings that run to hopwire.yaml. */
    private save(): void {
        const view = this.state.settings
        if (view === null) {
            return
        }
        void view.access.save(view.access.current).then(
            (sentence) => {
                view.access = { ...view.access, file: { ...view.access.file, exists: true } }
                this.flash(sentence)
            },
            (error: unknown) =>
                this.flash(error instanceof Error ? error.message : 'The file could not be written.', true)
        )
    }

    private quit(): void {
        this.state.typing = false
        this.state.menu = null
        this.state.stopping = true
        this.actions.interrupt()
    }

    /** Keys while the filter is typed. */
    private type(key: string): void {
        const { state } = this
        if (key === 'enter') {
            state.typing = false
        } else if (key === 'esc') {
            state.typing = false
            state.filter = ''
        } else if (key === 'backspace') {
            state.filter = state.filter.slice(0, -1)
        } else if (key === 'space') {
            state.filter += ' '
        } else if ([...key].length === 1) {
            state.filter += key
        }
        // The filter changes what the list holds: it shows the newest again
        state.selected = null
        state.top = null
    }

    private cursorKey(key: string, list: 'share' | 'tools', length: number, enter: () => void): void {
        const { cursor } = this.state
        if (key === 'up') {
            cursor[list] = Math.max(cursor[list] - 1, 0)
        } else if (key === 'down') {
            cursor[list] = Math.min(cursor[list] + 1, Math.max(length - 1, 0))
        } else if (key === 'enter' || key === 'space') {
            enter()
        }
    }

    private listKey(key: string): void {
        const { state } = this
        const height = this.bodyHeight
        switch (key) {
            case 'up':
                this.move(-1)
                break
            case 'down':
                this.move(1)
                break
            case 'pageup':
                this.move(-height)
                break
            case 'pagedown':
                this.move(height)
                break
            case 'home':
                this.move(-Infinity)
                break
            case 'end':
                this.follow()
                break
            case 'esc':
                // First back to the newest row, then away with the filter
                if (state.selected !== null || state.top !== null) {
                    this.follow()
                } else {
                    state.filter = ''
                    state.failedOnly = false
                }
                break
            case 'enter': {
                const entry = target(state)
                if (entry === null) {
                    this.flash('No request has come in yet.', true, false)
                } else {
                    this.open(entry.exchange.id)
                }
                break
            }
            case '/':
                state.typing = true
                break
            case 'n':
                this.nextFailed()
                break
            case 'g':
                this.follow()
                break
            case 'e':
                state.failedOnly = !state.failedOnly
                this.follow()
                break
            default:
                this.requestKey(key)
        }
    }

    private detailKey(key: string): void {
        const { state } = this
        const { detail } = state
        if (detail === null) {
            return
        }
        const entry = state.traffic.find(detail.id)
        const sections = entry === null ? [] : sectionsOf(state, entry)
        const turn = (step: number): void => {
            const at = sections.indexOf(detail.section) + step
            this.section(sections[(at + sections.length) % sections.length] ?? 'request')
        }
        switch (key) {
            case 'esc':
            case 'backspace':
                state.detail = null
                break
            case 'tab':
            case 'right':
                turn(1)
                break
            case 'shift-tab':
            case 'left':
                turn(-1)
                break
            case 'enter':
                break
            case 'n':
                this.nextFailed()
                break
            default: {
                const step = scrollStep(key, this.bodyHeight - 4)
                if (step !== 0) {
                    detail.scroll += step
                } else {
                    this.requestKey(key)
                }
            }
        }
    }

    /** Keys that act on the request the list or the opened view points at. */
    private requestKey(key: string): void {
        const { state } = this
        if (key === 'space') {
            if (target(state) === null) {
                this.flash('No request has come in yet.', true, false)
            } else {
                state.menu = 0
                state.used.add('actions')
            }
            return
        }
        const item = menuItems(state).find((entry) => entry.key === key)
        if (item !== undefined) {
            this.run(item)
        } else if (key === 'o') {
            this.openInspector('')
        } else if (key === 'c') {
            const url = state.info.publicUrl
            if (url === null) {
                this.flash('This tunnel has no public URL.', true, false)
            } else {
                this.copy(url, url)
            }
        } else if ((key === 'r' || key === 'i') && state.info.inspectorUrl === null) {
            this.flash('That needs the inspector; this run has none (--no-inspect).', true, false)
        }
    }

    private menuKey(key: string): void {
        const { state } = this
        const items = menuItems(state)
        if (key === 'up') {
            state.menu = Math.max((state.menu ?? 0) - 1, 0)
        } else if (key === 'down') {
            state.menu = Math.min((state.menu ?? 0) + 1, items.length - 1)
        } else if (key === 'enter') {
            this.runMenu()
        } else if (key === 'esc' || key === 'space' || key === 'q') {
            state.menu = null
        } else {
            const item = items.find((entry) => entry.key === key)
            if (item !== undefined) {
                state.menu = null
                this.run(item)
            }
        }
    }

    private runMenu(): void {
        const item = menuItems(this.state)[this.state.menu ?? 0]
        this.state.menu = null
        if (item !== undefined) {
            this.run(item)
        }
    }

    /** Moves the pick by rows; below the newest row the list follows again. */
    private move(rows: number): void {
        const { state } = this
        const window = listWindow(state, this.bodyHeight)
        const { shown } = window
        if (shown.length === 0) {
            return
        }
        const from = window.picked >= 0 ? window.picked : rows < 0 ? shown.length : window.top - 1
        const to = Math.max(from + rows, 0)
        if (to >= shown.length) {
            this.follow()
            return
        }
        // From here on the list stands still
        state.top = window.top
        state.selected = shown[to]?.exchange.id ?? null
    }

    /** Picks the next failed request after the picked one, from the top again after the last; opens it in a request. */
    private nextFailed(): void {
        const { state } = this
        const shown = listWindow(state, this.bodyHeight).shown
        const at = shown.findIndex((entry) => entry.exchange.id === (state.detail?.id ?? state.selected))
        const failed = (entry: (typeof shown)[number]): boolean => entry.exchange.response.status >= 400
        const next = shown.find((entry, index) => index > at && failed(entry)) ?? shown.find(failed)
        if (next === undefined) {
            this.flash('No request has failed.', false, false)
        } else if (state.detail !== null) {
            this.open(next.exchange.id)
        } else {
            this.pick(next.exchange.id)
        }
    }

    private pick(id: string): void {
        this.state.top = listWindow(this.state, this.bodyHeight).top
        this.state.selected = id
    }

    private follow(): void {
        this.state.selected = null
        this.state.top = null
    }

    private open(id: string): void {
        const { state } = this
        const entry = state.traffic.find(id)
        if (entry === null) {
            return
        }
        state.top = listWindow(state, this.bodyHeight).top
        state.selected = id
        state.detail = { id, section: 'request', scroll: 0, messages: null, logs: null, content: null }
    }

    private section(section: Section): void {
        const { detail } = this.state
        if (detail === null) {
            return
        }
        detail.section = section
        detail.scroll = 0
        if (section === 'messages' && detail.messages === null) {
            this.load(detail.id, 'messages')
        } else if (section === 'logs' && detail.logs === null) {
            this.load(detail.id, 'logs')
        }
    }

    /** Reads the messages of a WebSocket or the log entries of a request from the inspector of this run. */
    private load(id: string, what: 'messages' | 'logs'): void {
        const { state } = this
        const set = (lines: string[]): void => {
            if (state.detail?.id === id) {
                state.detail[what] = lines
                this.invalidate()
            }
        }
        const inspector = state.info.inspectorUrl
        if (inspector === null) {
            set(['This needs the inspector; this run has none (--no-inspect).'])
            return
        }
        const url =
            what === 'messages'
                ? `${inspector}/api/ws-messages/${encodeURIComponent(id)}`
                : `${inspector}/api/log-entries?exchangeId=${encodeURIComponent(id)}`
        this.actions.fetchJson(url).then(
            (answer) =>
                set(what === 'messages' ? messageLines(answer as WsMessagesPage) : logLines(answer as LogEntriesPage)),
            () => set(['The inspector did not answer.'])
        )
    }

    private run(item: MenuItem): void {
        const { state } = this
        const entry = target(state)
        state.used.add('actions')
        if (entry === null) {
            this.flash('No request has come in yet.', true, false)
            return
        }
        const { exchange } = entry
        const name = `${printable(exchange.request.method)} ${printable(exchange.request.path)}`
        switch (item.id) {
            case 'replay': {
                const inspector = state.info.inspectorUrl
                if (inspector !== null) {
                    this.flash(`Replaying ${name}`, false, false)
                    void this.actions.replay(inspector, exchange).then((problem) => {
                        if (problem !== null) {
                            this.flash(`Replay failed: ${problem}`, true)
                        }
                    })
                }
                break
            }
            case 'fix':
                this.copy(
                    `hopwire fix ${exchange.id}${state.extraArgs}`,
                    'the fix command; run it in a second terminal'
                )
                break
            case 'curl': {
                const service = state.info.services.find((entry2) => entry2.name === entry.label.trim())
                const base =
                    state.info.kind === 'watch' ? state.info.replayTarget : (service ?? state.info.services[0])?.url
                if (base === null || base === undefined) {
                    this.flash('There is nowhere on this machine to send it: start with --replay-target.', true, false)
                    break
                }
                const copy = curlCommand(exchange, base)
                const notes = [
                    ...(copy.credentials.length > 0 ? [`it carries ${copy.credentials.join(', ')}`] : []),
                    ...(copy.bodyLeftOut === null ? [] : [`no body: ${copy.bodyLeftOut}`]),
                ]
                this.copy(copy.command, `curl for ${name}${notes.length > 0 ? ` (${notes.join('; ')})` : ''}`)
                break
            }
            case 'inspector':
                this.openInspector(`#exchange=${encodeURIComponent(exchange.id)}`)
                break
        }
    }

    private openInspector(fragment: string): void {
        const inspector = this.state.info.inspectorUrl
        if (inspector === null) {
            this.flash('There is no inspector in this run (--no-inspect).', true, false)
            return
        }
        const url = `${inspector}/${fragment}`
        this.flash(
            this.actions.openBrowser(url) ? 'Opened the inspector in your browser.' : `Open ${url} in your browser.`,
            false,
            false
        )
    }

    private copy(text: string, what: string): void {
        void this.actions.copy(text).then((how) => {
            this.flash(
                `${how === 'copied' ? 'Copied' : 'Sent to the clipboard of the terminal:'} ${what}`,
                false,
                false
            )
        })
    }

    private copyShare(): void {
        const item = shareItems(this.state)[this.state.cursor.share]
        if (item !== undefined) {
            this.copy(item.copy, item.title.toLowerCase())
        }
    }

    private copyTool(): void {
        const tool = tools(this.state)[this.state.cursor.tools]
        if (tool !== undefined) {
            this.copy(tool.command, 'the command; run it in a second terminal')
        }
    }
}

/** Rows a key scrolls a text by; 0 for a key that does not scroll. */
function scrollStep(key: string, page: number): number {
    switch (key) {
        case 'up':
            return -1
        case 'down':
            return 1
        case 'pageup':
            return -Math.max(page - 1, 1)
        case 'pagedown':
            return Math.max(page - 1, 1)
        case 'home':
            return -Infinity
        case 'end':
            return Infinity
        default:
            return 0
    }
}

/** The line for a failed request whose replay passed. */
export function fixedNote(original: CapturedExchange, replay: CapturedExchange, tries: number): string {
    return `Fixed: ${printable(original.request.method)} ${printable(original.request.path)} ${original.response.status} → ${replay.response.status}${
        tries > 1 ? ` on try ${tries}` : ''
    }`
}

/** A provider as its name is written. */
function providerName(provider: string): string {
    const names: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', paypal: 'PayPal' }
    return names[provider.toLowerCase()] ?? `${provider.slice(0, 1).toUpperCase()}${provider.slice(1)}`
}

/** How long a run took, in the largest unit that says it: 40 s, 12 min, 3 h 5 min. */
export function formatRun(ms: number): string {
    const seconds = Math.max(Math.round(ms / 1000), 0)
    if (seconds < 60) {
        return `${seconds} s`
    }
    const minutes = Math.floor(seconds / 60)
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

/** What a run was mostly about: the endpoint that was called most, and the slowest request. Replays are left out. */
export function runRecap(exchanges: readonly CapturedExchange[]): {
    busiest: { name: string; count: number } | null
    slowest: { name: string; durationMs: number } | null
} {
    const counts = new Map<string, number>()
    let slowest: { name: string; durationMs: number } | null = null
    for (const exchange of exchanges) {
        if (exchange.source === 'replay') {
            continue
        }
        // The endpoint is the path without its query
        const name = `${exchange.request.method} ${exchange.request.path.split('?')[0] ?? ''}`
        counts.set(name, (counts.get(name) ?? 0) + 1)
        if (slowest === null || exchange.response.durationMs > slowest.durationMs) {
            slowest = { name, durationMs: exchange.response.durationMs }
        }
    }
    let busiest: { name: string; count: number } | null = null
    for (const [name, count] of counts) {
        if (busiest === null || count > busiest.count) {
            busiest = { name, count }
        }
    }
    // One endpoint called once is no finding
    return {
        busiest: busiest !== null && busiest.count > 1 ? busiest : null,
        slowest: exchanges.length > 1 ? slowest : null,
    }
}

/** What changed between a request and its replay, in one line. */
export function replayNote(original: CapturedExchange, replay: CapturedExchange): string {
    const was = original.response
    const now = replay.response
    const status = was.status === now.status ? `same status ${now.status}` : `${was.status} → ${now.status}`
    const body =
        was.bodyTruncated || now.bodyTruncated
            ? 'body not compared'
            : was.bodyBase64 === now.bodyBase64
              ? 'same body'
              : 'body changed'
    return `Replay of ${printable(original.request.method)} ${printable(original.request.path)}: ${status}, ${body}, ${formatDuration(was.durationMs)} → ${formatDuration(now.durationMs)}`
}

/** The messages of a WebSocket as lines: when, which way, and the text or the size. */
export function messageLines(page: WsMessagesPage): string[] {
    const lines: string[] = []
    for (const block of page.blocks ?? []) {
        for (const message of block.messages) {
            const time = `+${(message.atMs / 1000).toFixed(3)} s`.padStart(11)
            const way = message.direction === 'in' ? '→ service' : '← client '
            const data = Buffer.from(message.dataBase64, 'base64')
            const text = message.binary
                ? `binary, ${message.length} bytes`
                : printable(data.toString('utf8').replaceAll('\n', ' ').replaceAll('\t', ' '))
            lines.push(`${time}  ${way}  ${text}${message.truncated ? ' … (cut by the capture)' : ''}`)
        }
        if (block.close !== undefined) {
            const { close } = block
            lines.push(
                '',
                `closed by ${close.by === 'hopwire' ? 'Hopwire' : `the ${close.by}`} with ${close.code}${close.reason === '' ? '' : ` (${printable(close.reason)})`}${
                    close.omittedMessages > 0
                        ? `; ${close.omittedMessages} messages past the limit were not recorded`
                        : ''
                }`
            )
        }
    }
    if (page.more) {
        lines.push('', 'More messages are in the inspector.')
    }
    return lines.length === 0 ? ['No message was recorded.'] : lines
}

/** The log entries written during a request, as lines. */
export function logLines(page: LogEntriesPage): string[] {
    const lines: string[] = []
    for (const { block } of page.blocks ?? []) {
        for (const entry of block.entries) {
            const [first = '', ...rest] = entry.text.split(/\r?\n/)
            lines.push(`${printable(block.source)}  ${printable(first)}`)
            lines.push(...rest.map((line) => `  ${printable(line.replaceAll('\t', '  '))}`))
            if (entry.truncated) {
                lines.push('  … (cut by the capture)')
            }
        }
    }
    return lines.length === 0 ? ['No log entry was written during this request.'] : lines
}
