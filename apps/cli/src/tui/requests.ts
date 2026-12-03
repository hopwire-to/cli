import type { CapturedExchange } from '@hopwire/protocol'
import { printable } from '../output.js'
import {
    CREDENTIAL_HEADERS,
    SOURCE_WORDS,
    bodyLines,
    clock,
    formatDuration,
    hidden,
    paint,
    signatureMark,
    signatureSentence,
    statusTone,
    type TerminalLook,
} from '../terminal.js'
import { recogniseWebhook } from '../webhook.js'
import { LineBuilder, bold, muted, rule } from './chrome.js'
import type { Entry } from './model.js'
import type { Line } from './screen.js'
import { hitLine, isSplit, listWindow, sectionsOf, type Section, type State, type Ui } from './state.js'
import { after, clip, fit, onBackground, sides, width as widthOf, wrapHard } from './text.js'

/**
 * The Requests tab: the live list, one request opened, and the menu of what can be done with a request.
 */

/** The background of the picked row. */
function highlight(look: TerminalLook): string {
    const light = look.palette.mark === null
    return look.truecolor ? (light ? '48;2;226;232;240' : '48;2;30;41;59') : light ? '48;5;254' : '48;5;237'
}

/** The list: one row per exchange, the newest at the bottom, the picked one with a bar. */
export function listLines(state: State, ui: Ui, width: number, height: number): Line[] {
    const { look } = ui
    const { shown, top, picked } = listWindow(state, height)
    if (shown.length === 0) {
        return emptyList(state, ui, width, height)
    }
    const lines: Line[] = []
    for (let row = 0; row < height; row += 1) {
        const index = top + row
        const entry = shown[index]
        if (entry === undefined) {
            lines.push({ text: '' })
            continue
        }
        const text = ui.row(entry, width - 2)
        // A failed request whose replay passed keeps its status and gets a mark: it is done with
        const mark = state.fixed.has(entry.exchange.id) ? paint(look, '✓', look.palette.ok, true) : ' '
        lines.push({
            text:
                index === picked
                    ? onBackground(
                          `${paint(look, '▌', look.palette.green)}${mark}${fit(text, width - 2)}`,
                          highlight(look)
                      )
                    : ` ${mark}${text}`,
            hits: hitLine(`row:${entry.exchange.id}`, width),
        })
    }
    return lines
}

/** Before the first request, or when the filter keeps nothing: where requests go, in the middle of the list. */
function emptyList(state: State, ui: Ui, width: number, height: number): Line[] {
    const { look } = ui
    const { info } = state
    const text: string[] = []
    if (state.traffic.entries.length > 0) {
        text.push('No request matches the filter.', muted(look, 'esc clears it'))
    } else if (info.kind === 'watch') {
        text.push("Waiting for requests in your teammate's log.")
    } else {
        text.push('Waiting for requests.', '')
        for (const service of info.services) {
            const name = service.name === '' ? '' : `${service.name}  `
            text.push(`${muted(look, `${name}Send them to`)} ${service.url ?? ''}`)
            if (service.publicUrl !== null) {
                text.push(
                    `${muted(look, `${' '.repeat(name.length)}or to`)} ${paint(look, service.publicUrl, look.palette.cyan)}`
                )
            }
        }
    }
    const lines: Line[] = Array.from({ length: height }, () => ({ text: '' }))
    const first = Math.max(Math.floor((height - text.length) / 3), 0)
    text.forEach((line, index) => {
        if (first + index < height) {
            lines[first + index] = {
                text: `${' '.repeat(Math.max(Math.floor((width - widthOf(line)) / 2), 0))}${line}`,
            }
        }
    })
    return lines
}

export const SECTION_TITLES: Record<Section, string> = {
    request: 'Request',
    response: 'Response',
    messages: 'Messages',
    logs: 'Logs',
}

/** Headers and body of one side of an exchange as lines, nothing cut: long lines are wrapped. */
function sideLines(
    look: TerminalLook,
    headers: CapturedExchange['request']['headers'],
    bodyBase64: string,
    truncated: boolean,
    width: number
): string[] {
    const lines: string[] = []
    const names = Math.min(Math.max(...headers.map(([name]) => name.length), 0), 28) + 2
    for (const [name, value] of headers) {
        const shown = printable(CREDENTIAL_HEADERS.has(name.toLowerCase()) ? hidden(value) : value)
        const label = fit(printable(name), names)
        wrapHard(shown, Math.max(width - names, 16)).forEach((part, index) => {
            lines.push(`${index === 0 ? muted(look, label) : ' '.repeat(names)}${part}`)
        })
    }
    if (headers.length === 0) {
        lines.push(muted(look, 'no headers'))
    }
    lines.push('')
    const body = Buffer.from(bodyBase64, 'base64')
    if (body.byteLength === 0) {
        lines.push(muted(look, 'no body'))
        return lines
    }
    for (const line of bodyLines(body, truncated)) {
        lines.push(...wrapHard(printable(line.replaceAll('\t', '  ')), width))
    }
    if (truncated) {
        lines.push(
            '',
            paint(look, 'The body was longer than the capture limit; only its start was recorded.', look.palette.warn)
        )
    }
    return lines
}

/** The lines of the section that is shown; kept until the section or the width changes. */
function contentLines(state: State, ui: Ui, entry: Entry, width: number): string[] {
    const { detail } = state
    if (detail === null) {
        return []
    }
    const { look } = ui
    const { exchange } = entry
    const loaded = detail.section === 'messages' ? detail.messages : detail.section === 'logs' ? detail.logs : []
    const key = `${detail.section}:${width}:${loaded === null ? 'loading' : loaded.length}`
    if (detail.content?.key === key) {
        return detail.content.lines
    }
    let lines: string[]
    switch (detail.section) {
        case 'request':
            lines = sideLines(
                look,
                exchange.request.headers,
                exchange.request.bodyBase64,
                exchange.request.bodyTruncated,
                width
            )
            break
        case 'response':
            lines = sideLines(
                look,
                exchange.response.headers,
                exchange.response.bodyBase64,
                exchange.response.bodyTruncated,
                width
            )
            break
        default:
            lines =
                loaded === null
                    ? [muted(look, 'Loading…')]
                    : loaded.flatMap((line) => (line === '' ? [''] : wrapHard(line, width)))
    }
    detail.content = { key, lines }
    return lines
}

/** One request, opened: a title, its sections as tabs, and the section that is shown, scrolled. */
export function detailLines(state: State, ui: Ui, width: number, height: number): Line[] {
    const { look } = ui
    const { palette } = look
    const { detail } = state
    const entry = detail === null ? null : state.traffic.find(detail.id)
    if (detail === null || entry === null) {
        return Array.from({ length: height }, () => ({ text: '' }))
    }
    const { exchange } = entry
    const { request, response } = exchange

    const title = new LineBuilder()
        .add(`${paint(look, '‹', palette.green, true)} `, 'key:esc')
        .add(`${bold(look, printable(request.method))} ${printable(request.path)}`)
        .line()
    const facts = [
        paint(look, String(response.status), statusTone(palette, response.status)),
        formatDuration(response.durationMs),
        SOURCE_WORDS[exchange.source] ?? exchange.source,
        clock(exchange.timestamp),
    ].join(muted(look, ' · '))

    const webhook = recogniseWebhook(exchange)
    const check = ui.signature(entry)
    const mark = check === null ? null : signatureMark(check, palette)
    const second =
        webhook === null
            ? muted(look, `  id ${printable(exchange.id)}`)
            : `  ${printable(`${webhook.provider}${webhook.event === null ? '' : ` ${webhook.event}`}`)}${
                  check === null || mark === null
                      ? ''
                      : `  ${paint(look, mark.symbol, mark.tone, true)} ${muted(look, signatureSentence(check))}`
              }`

    const sections = new LineBuilder().add(' ')
    for (const section of sectionsOf(state, entry)) {
        const label = SECTION_TITLES[section]
        sections.add(
            section === detail.section ? `\u001b[4m${bold(look, label)}\u001b[0m` : muted(look, label),
            `section:${section}`
        )
        sections.add('   ')
    }

    const room = Math.max(height - 4, 1)
    const content = contentLines(state, ui, entry, Math.max(width - 2, 20))
    detail.scroll = Math.min(Math.max(detail.scroll, 0), Math.max(content.length - room, 0))
    const from = detail.scroll
    const position =
        content.length > room
            ? muted(look, `lines ${from + 1} to ${Math.min(from + room, content.length)} of ${content.length} `)
            : ''
    const lines: Line[] = [
        { text: sides(title.text, `${facts} `, width), hits: title.hits },
        { text: second },
        { text: sides(sections.line().text, position, width), hits: sections.line().hits },
        rule(look, width),
    ]
    for (let row = 0; row < room; row += 1) {
        lines.push({ text: ` ${content[from + row] ?? ''}` })
    }
    return lines.slice(0, height)
}

/** The Requests tab: the list, the opened request, or both side by side in a wide window. */
export function requestsLines(state: State, ui: Ui, width: number, height: number): Line[] {
    const lines =
        state.detail === null
            ? listLines(state, ui, width, height)
            : isSplit(width)
              ? beside(state, ui, width, height)
              : detailLines(state, ui, width, height)
    return state.menu === null ? lines : withMenu(state, ui, lines, width, height)
}

/** The list on the left and the opened request on the right. */
function beside(state: State, ui: Ui, width: number, height: number): Line[] {
    const leftWidth = Math.max(Math.floor(width * 0.4), 62)
    const rightWidth = width - leftWidth - 1
    // The list keeps the opened request picked and in view
    const list = listLines({ ...state, selected: state.detail?.id ?? state.selected }, ui, leftWidth, height)
    const detail = detailLines(state, ui, rightWidth, height)
    const bar = muted(ui.look, '│')
    return list.map((left, row) => {
        const right = detail[row] ?? { text: '' }
        return {
            text: `${fit(left.text, leftWidth)}${bar}${right.text}`,
            hits: [
                ...(left.hits ?? []).map((hit) => ({ ...hit, to: Math.min(hit.to, leftWidth) })),
                ...(right.hits ?? []).map((hit) => ({
                    ...hit,
                    from: hit.from + leftWidth + 1,
                    to: hit.to + leftWidth + 1,
                })),
            ],
        }
    })
}

export interface MenuItem {
    id: 'replay' | 'fix' | 'curl' | 'inspector'
    label: string
    key: string
}

/** What can be done with a request, in words. Replay and the inspector need the inspector of this run. */
export function menuItems(state: State): MenuItem[] {
    const inspector = state.info.inspectorUrl !== null
    return [
        ...(inspector ? [{ id: 'replay', label: 'Replay', key: 'r' } as const] : []),
        { id: 'fix', label: 'Fix until it passes', key: 'f' },
        { id: 'curl', label: 'Copy as curl', key: 'y' },
        ...(inspector ? [{ id: 'inspector', label: 'Open in the inspector', key: 'i' } as const] : []),
    ]
}

/** The actions menu drawn over the lines of the tab, next to the picked row. */
function withMenu(state: State, ui: Ui, lines: Line[], width: number, height: number): Line[] {
    const { look } = ui
    const items = menuItems(state)
    const entry = state.detail !== null ? state.traffic.find(state.detail.id) : null
    const { shown, top, picked } = listWindow(state, height)
    const of = entry ?? shown[picked] ?? shown[shown.length - 1]
    const title =
        of === undefined ? 'Actions' : clip(printable(`${of.exchange.request.method} ${of.exchange.request.path}`), 26)
    const inner = Math.max(...items.map((item) => item.label.length + 6), widthOf(title) + 2, 28)
    const boxWidth = inner + 2
    const boxHeight = items.length + 2
    const x = Math.max(Math.min(4, width - boxWidth), 0)
    // Under the picked row when there is room, else above it
    const anchor = state.detail !== null || picked < 0 ? 1 : picked - top + 1
    const y = Math.max(anchor + boxHeight <= height ? anchor : anchor - boxHeight - 1, 0)

    const box: Line[] = [
        { text: muted(look, `┌ ${title} ${'─'.repeat(Math.max(inner - widthOf(title) - 2, 0))}┐`) },
        ...items.map((item, index) => {
            const current = index === state.menu
            const label = ` ${current ? paint(look, '▸', look.palette.green, true) : ' '} ${fit(item.label, inner - 6)} ${muted(look, item.key)} `
            return {
                text: `${muted(look, '│')}${current ? onBackground(label, highlight(look)) : label}${muted(look, '│')}`,
                hits: [{ from: 0, to: boxWidth, id: `menu:${index}` }],
            }
        }),
        { text: muted(look, `└${'─'.repeat(inner)}┘`) },
    ]

    return lines.map((line, row) => {
        const part = box[row - y]
        if (part === undefined) {
            return line
        }
        return {
            text: `${fit(clip(line.text, x, false), x)}${part.text}${after(line.text, x + boxWidth)}`,
            hits: [
                ...(part.hits ?? []).map((hit) => ({ ...hit, from: hit.from + x, to: hit.to + x })),
                ...(line.hits ?? []),
            ],
        }
    })
}
