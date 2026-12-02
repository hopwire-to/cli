/**
 * Text as the terminal shows it: how many columns it takes, cut and padded to a width, with the escape sequences for
 * colour and links left whole. Everything the full-screen view draws passes through here, so a wide character or an
 * emoji in a path or a body cannot push a line out of its place.
 */

const RESET = '\u001b[0m'
const LINK_END = '\u001b]8;;\u001b\\'

/** A colour or style sequence, or the start or end of a link. */
// eslint-disable-next-line no-control-regex -- escape sequences start with ESC
const ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\]8;;[^\u001b\u0007]*(?:\u001b\\|\u0007)/y

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** Ranges of code points a terminal draws two columns wide (East Asian wide and fullwidth, emoji). */
const WIDE: ReadonlyArray<readonly [number, number]> = [
    [0x1100, 0x115f],
    [0x231a, 0x231b],
    [0x23e9, 0x23ec],
    [0x2e80, 0x303e],
    [0x3041, 0x33ff],
    [0x3400, 0x4dbf],
    [0x4e00, 0x9fff],
    [0xa000, 0xa4cf],
    [0xa960, 0xa97f],
    [0xac00, 0xd7a3],
    [0xf900, 0xfaff],
    [0xfe30, 0xfe4f],
    [0xff00, 0xff60],
    [0xffe0, 0xffe6],
    [0x1f300, 0x1f64f],
    [0x1f680, 0x1f6ff],
    [0x1f900, 0x1f9ff],
    [0x1fa70, 0x1faff],
    [0x20000, 0x3fffd],
]

/** Columns of one grapheme: 0 for what does not advance the cursor, 2 for wide characters and emoji, else 1. */
export function graphemeWidth(grapheme: string): number {
    const code = grapheme.codePointAt(0) ?? 0
    if (code < 0x20 || (code >= 0x7f && code < 0xa0)) {
        return 0
    }
    if (/^[\p{Mn}\p{Me}\p{Cf}]/u.test(grapheme)) {
        return 0
    }
    // A character with the emoji variation selector is drawn as an emoji, two columns wide
    if (grapheme.includes('️')) {
        return 2
    }
    return WIDE.some(([from, to]) => code >= from && code <= to) ? 2 : 1
}

/** A text in pieces: escape sequences, and graphemes with their width. */
function* pieces(text: string): Generator<{ escape: string } | { grapheme: string; width: number }> {
    let index = 0
    let run = ''
    const flush = function* (): Generator<{ grapheme: string; width: number }> {
        if (run !== '') {
            for (const { segment } of graphemes.segment(run)) {
                yield { grapheme: segment, width: graphemeWidth(segment) }
            }
            run = ''
        }
    }
    while (index < text.length) {
        if (text.charCodeAt(index) === 0x1b) {
            ESCAPE.lastIndex = index
            const match = ESCAPE.exec(text)
            if (match !== null) {
                yield* flush()
                yield { escape: match[0] }
                index += match[0].length
                continue
            }
        }
        run += text[index]
        index += 1
    }
    yield* flush()
}

/** Columns a text takes on the terminal; escape sequences take none. */
export function width(text: string): number {
    let columns = 0
    for (const piece of pieces(text)) {
        columns += 'escape' in piece ? 0 : piece.width
    }
    return columns
}

/** The text without its escape sequences. */
export function plain(text: string): string {
    let result = ''
    for (const piece of pieces(text)) {
        result += 'escape' in piece ? '' : piece.grapheme
    }
    return result
}

/**
 * The first `max` columns of a text. What is cut ends in an ellipsis; colours and a link that were open are closed, so
 * nothing runs on into what is drawn after it.
 */
export function clip(text: string, max: number, ellipsis = true): string {
    if (max <= 0) {
        return ''
    }
    if (width(text) <= max) {
        return text
    }
    const room = ellipsis ? max - 1 : max
    let result = ''
    let columns = 0
    let styled = false
    for (const piece of pieces(text)) {
        if ('escape' in piece) {
            result += piece.escape
            styled = true
        } else if (columns + piece.width > room) {
            break
        } else {
            result += piece.grapheme
            columns += piece.width
        }
    }
    return `${result}${ellipsis ? '…' : ''}${styled ? `${RESET}${LINK_END}` : ''}`
}

/** A text cut or padded with spaces to exactly `columns`. */
export function fit(text: string, columns: number): string {
    const cut = clip(text, columns)
    return `${cut}${' '.repeat(Math.max(columns - width(cut), 0))}`
}

/** What is left of a text after its first `columns` columns, in the colours that were set until there. */
export function after(text: string, columns: number): string {
    let skipped = 0
    let styles = ''
    let rest = ''
    for (const piece of pieces(text)) {
        if (skipped >= columns) {
            rest += 'escape' in piece ? piece.escape : piece.grapheme
        } else if ('escape' in piece) {
            styles = piece.escape === RESET ? '' : `${styles}${piece.escape}`
        } else {
            skipped += piece.width
            // A wide character cut in half leaves a space
            if (skipped > columns) {
                rest += ' '
            }
        }
    }
    return `${styles}${rest}`
}

/** A plain text in lines of at most `columns` columns, cut wherever the line is full. */
export function wrapHard(text: string, columns: number): string[] {
    if (columns <= 0) {
        return [text]
    }
    const lines: string[] = []
    let line = ''
    let used = 0
    for (const { segment } of graphemes.segment(text)) {
        const wide = graphemeWidth(segment)
        if (used + wide > columns && line !== '') {
            lines.push(line)
            line = ''
            used = 0
        }
        line += segment
        used += wide
    }
    lines.push(line)
    return lines
}

/** A line on a background: the background is set again after every reset inside the text. */
export function onBackground(text: string, background: string): string {
    const start = `\u001b[${background}m`
    return `${start}${text.replaceAll(RESET, `${RESET}${start}`)}${RESET}`
}

/** Two texts on one line: the left one cut so that the right one always fits, spaces between them. */
export function sides(left: string, right: string, columns: number): string {
    const rightWidth = Math.min(width(right), columns)
    const shownRight = clip(right, rightWidth)
    const room = columns - rightWidth - (rightWidth > 0 ? 1 : 0)
    return `${fit(left, Math.max(room, 0))}${rightWidth > 0 && room >= 0 ? ' ' : ''}${shownRight}`
}
