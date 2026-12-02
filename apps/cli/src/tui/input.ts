/**
 * What the terminal sends while the full-screen view runs, as events: a key by its name, a mouse button pressed at a
 * cell, the wheel turned. The terminal is in raw mode and reports the mouse in the SGR format (1006).
 */

export type InputEvent =
    | { type: 'key'; key: string }
    | { type: 'click'; x: number; y: number }
    | { type: 'wheel'; step: -1 | 1; x: number; y: number }

/** Keys that arrive as an escape sequence, by what follows ESC [ or ESC O. */
const SEQUENCES: Record<string, string> = {
    A: 'up',
    B: 'down',
    C: 'right',
    D: 'left',
    H: 'home',
    F: 'end',
    Z: 'shift-tab',
    '1~': 'home',
    '4~': 'end',
    '5~': 'pageup',
    '6~': 'pagedown',
    '7~': 'home',
    '8~': 'end',
    '3~': 'delete',
}

const CONTROL: Record<string, string> = {
    '\r': 'enter',
    '\n': 'enter',
    '\t': 'tab',
    '\u007f': 'backspace',
    '\b': 'backspace',
    '\u0003': 'ctrl-c',
    '\u0004': 'ctrl-d',
    '\u001b': 'esc',
    ' ': 'space',
}

// eslint-disable-next-line no-control-regex -- escape sequences start with ESC
const MOUSE = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])/
// eslint-disable-next-line no-control-regex
const CSI = /^\u001b(?:\[|O)([0-9;]*[A-Za-z~])/

/** The events in one chunk of input. Cells count from 0. */
export function parseInput(chunk: string): InputEvent[] {
    const events: InputEvent[] = []
    let rest = chunk
    while (rest.length > 0) {
        const mouse = MOUSE.exec(rest)
        if (mouse !== null) {
            const button = Number(mouse[1])
            const x = Number(mouse[2]) - 1
            const y = Number(mouse[3]) - 1
            if ((button & 64) !== 0) {
                events.push({ type: 'wheel', step: (button & 1) === 0 ? -1 : 1, x, y })
            } else if (mouse[4] === 'M' && (button & 3) === 0 && (button & 32) === 0) {
                // The left button going down; releases, other buttons and drags are not used
                events.push({ type: 'click', x, y })
            }
            rest = rest.slice(mouse[0].length)
            continue
        }
        const sequence = CSI.exec(rest)
        if (sequence !== null) {
            const key = SEQUENCES[sequence[1] ?? '']
            if (key !== undefined) {
                events.push({ type: 'key', key })
            }
            rest = rest.slice(sequence[0].length)
            continue
        }
        // Alt or Option with a key arrives as ESC and the key: it is no Esc and no key of the view
        if (rest.charCodeAt(0) === 0x1b && rest.length > 1) {
            rest = rest.slice(1 + String.fromCodePoint(rest.codePointAt(1) ?? 0).length)
            continue
        }
        const character = String.fromCodePoint(rest.codePointAt(0) ?? 0)
        const control = CONTROL[character]
        if (control !== undefined) {
            events.push({ type: 'key', key: control })
        } else if ((character.codePointAt(0) ?? 0) >= 0x20) {
            events.push({ type: 'key', key: character })
        }
        rest = rest.slice(character.length)
    }
    return events
}
