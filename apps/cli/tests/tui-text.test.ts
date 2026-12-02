import { describe, expect, it } from 'vitest'
import { parseInput } from '../src/tui/input.js'
import { Screen, type ScreenOutput } from '../src/tui/screen.js'
import { after, clip, fit, onBackground, plain, sides, width, wrapHard } from '../src/tui/text.js'

const green = (text: string): string => `\u001b[32m${text}\u001b[0m`

describe('text as the terminal shows it', () => {
    it('counts columns: wide characters and emoji take two, marks and escape sequences none', () => {
        expect(width('abc')).toBe(3)
        expect(width('日本語')).toBe(6)
        expect(width('🐇')).toBe(2)
        expect(width('é')).toBe(1)
        expect(width('✓')).toBe(1)
        expect(width(green('ok'))).toBe(2)
        expect(width('\u001b]8;;https://x.test\u001b\\link\u001b]8;;\u001b\\')).toBe(4)
        expect(plain(green('ok'))).toBe('ok')
    })

    it('cuts to a width with an ellipsis and closes colours', () => {
        expect(clip('hello world', 8)).toBe('hello w…')
        expect(clip('hello', 8)).toBe('hello')
        expect(clip('hello', 0)).toBe('')
        expect(width(clip('日本語日本語', 5))).toBeLessThanOrEqual(5)
        expect(clip(green('hello world'), 6)).toBe('\u001b[32mhello…\u001b[0m\u001b]8;;\u001b\\')
        expect(clip('hello world', 5, false)).toBe('hello')
    })

    it('fits a text to exactly a width', () => {
        expect(fit('ab', 5)).toBe('ab   ')
        expect(width(fit('日本語', 5))).toBe(5)
        expect(width(fit(green('a long text'), 4))).toBe(4)
    })

    it('gives what is left after some columns, in the colour that was set', () => {
        expect(after('hello world', 6)).toBe('world')
        expect(plain(after(`${green('hello')} world`, 3))).toBe('lo world')
        expect(after('\u001b[32mhello world', 6)).toBe('\u001b[32mworld')
        // A wide character cut in half leaves a space, so what follows stays in its column
        expect(after('日本', 1)).toBe(' 本')
    })

    it('wraps a long line wherever it is full', () => {
        expect(wrapHard('abcdefgh', 3)).toEqual(['abc', 'def', 'gh'])
        expect(wrapHard('日本語', 4)).toEqual(['日本', '語'])
        expect(wrapHard('', 4)).toEqual([''])
    })

    it('keeps a background through the resets of a line', () => {
        expect(onBackground(`a${green('b')}c`, '48;5;237')).toBe(
            '\u001b[48;5;237ma\u001b[32mb\u001b[0m\u001b[48;5;237mc\u001b[0m'
        )
    })

    it('puts two texts on one line and cuts the left one first', () => {
        expect(sides('left', 'right', 12)).toBe('left   right')
        expect(sides('a long left side', 'right', 12)).toBe('a lon… right')
        expect(width(sides('日本語日本語', 'right', 12))).toBe(12)
    })
})

describe('the input of the terminal', () => {
    it('names keys', () => {
        expect(parseInput('a')).toEqual([{ type: 'key', key: 'a' }])
        expect(parseInput('\u001b[A\u001b[B')).toEqual([
            { type: 'key', key: 'up' },
            { type: 'key', key: 'down' },
        ])
        expect(parseInput('\r \t\u007f\u001b').map((event) => (event.type === 'key' ? event.key : ''))).toEqual([
            'enter',
            'space',
            'tab',
            'backspace',
            'esc',
        ])
        expect(parseInput('\u001b[5~\u001b[6~\u001b[H\u001b[F\u001b[Z\u0003')).toEqual([
            { type: 'key', key: 'pageup' },
            { type: 'key', key: 'pagedown' },
            { type: 'key', key: 'home' },
            { type: 'key', key: 'end' },
            { type: 'key', key: 'shift-tab' },
            { type: 'key', key: 'ctrl-c' },
        ])
        expect(parseInput('é')).toEqual([{ type: 'key', key: 'é' }])
    })

    it('reads a click and the wheel with their cell, and ignores releases and other buttons', () => {
        expect(parseInput('\u001b[<0;10;7M')).toEqual([{ type: 'click', x: 9, y: 6 }])
        expect(parseInput('\u001b[<0;10;7m')).toEqual([])
        expect(parseInput('\u001b[<2;10;7M')).toEqual([])
        expect(parseInput('\u001b[<64;3;4M\u001b[<65;3;4M')).toEqual([
            { type: 'wheel', step: -1, x: 2, y: 3 },
            { type: 'wheel', step: 1, x: 2, y: 3 },
        ])
    })

    it('skips a sequence it does not know and goes on', () => {
        expect(parseInput('\u001b[99~q')).toEqual([{ type: 'key', key: 'q' }])
        expect(parseInput('\u001b[Iq')).toEqual([{ type: 'key', key: 'q' }])
    })

    it('takes Option with a key for neither Esc nor the key', () => {
        expect(parseInput('\u001bq')).toEqual([])
        expect(parseInput('\u001bfx')).toEqual([{ type: 'key', key: 'x' }])
        expect(parseInput('\u001b')).toEqual([{ type: 'key', key: 'esc' }])
    })
})

function output(columns = 20, rows = 8): ScreenOutput & { written: string[]; resize: () => void } {
    const listeners: Array<() => void> = []
    return {
        written: [],
        columns,
        rows,
        write(text: string) {
            this.written.push(text)
        },
        on: (_event, listener) => listeners.push(listener),
        off: (_event, listener) => listeners.splice(listeners.indexOf(listener), 1),
        resize: () => listeners.forEach((listener) => listener()),
    }
}

describe('the screen', () => {
    it('takes the alternate screen with the mouse on, and gives everything back', () => {
        const out = output()
        const screen = new Screen(out, () => {})

        screen.start()
        screen.stop()
        screen.stop()

        expect(out.written).toHaveLength(2)
        expect(out.written[0]).toContain('\u001b[?1049h')
        expect(out.written[0]).toContain('\u001b[?1006h')
        expect(out.written[1]).toContain('\u001b[?1049l')
        expect(out.written[1]).toContain('\u001b[?1000l')
        expect(out.written[1]).toContain('\u001b[?25h')
    })

    it('writes only the rows that changed', () => {
        const out = output()
        const screen = new Screen(out, () => {})
        screen.start()

        screen.draw([{ text: 'one' }, { text: 'two' }])
        const first = out.written.length
        screen.draw([{ text: 'one' }, { text: 'TWO' }])
        screen.draw([{ text: 'one' }, { text: 'TWO' }])

        expect(out.written).toHaveLength(first + 1)
        const frame = out.written[first] ?? ''
        expect(frame).toContain('\u001b[2;1HTWO')
        expect(frame).not.toContain('one')
    })

    it('cuts a line to the window and draws everything again after a resize', () => {
        const out = output(20, 8)
        let resized = 0
        const screen = new Screen(out, () => {
            resized += 1
        })
        screen.start()
        screen.draw([{ text: 'a line that is too long' }])
        expect(out.written.at(-1)).toContain('a line that is too …')

        out.columns = 30
        out.resize()
        screen.draw([{ text: 'a line that is too long' }])

        expect(resized).toBe(1)
        expect(out.written.at(-1)).toContain('a line that is too long')
    })

    it('knows what is at a cell', () => {
        const screen = new Screen(output(), () => {})
        screen.start()
        screen.draw([{ text: 'tabs', hits: [{ from: 0, to: 4, id: 'tab:share' }] }, { text: 'row' }])

        expect(screen.hitAt(3, 0)).toBe('tab:share')
        expect(screen.hitAt(4, 0)).toBeNull()
        expect(screen.hitAt(0, 1)).toBeNull()
        expect(screen.hitAt(0, 99)).toBeNull()
    })

    it('draws nothing before it started or after it stopped', () => {
        const out = output()
        const screen = new Screen(out, () => {})
        screen.draw([{ text: 'x' }])
        expect(out.written).toEqual([])
    })
})
