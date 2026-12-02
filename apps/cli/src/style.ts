/**
 * Colour for the lines the commands print, added where they reach a terminal. The commands print plain text; this
 * recognises the kinds of line by their shape, so a pipe, a file and a test see exactly what the commands wrote.
 */

const BOLD = '1'
const DIM = '2'
const RED = '31'
const GREEN = '32'
const YELLOW = '33'
const CYAN = '36'

/** Width of a label and its padding: every line of facts starts with one. */
const LABEL_WIDTH = 13

/** Labels that warn. */
const WARNING_LABELS = new Set(['Notice', 'Limit'])

/** Colour only for a terminal that takes it, and never when NO_COLOR is set (https://no-color.org). */
export function wantsColor(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv): boolean {
    return stream.isTTY === true && (env.NO_COLOR ?? '') === '' && env.TERM !== 'dumb'
}

/** One printed line with colour. A line of no known shape is returned as it is. */
export function decorate(line: string): string {
    if (line === 'Next steps') {
        return paint(line, BOLD)
    }
    // A check of verify or chaos: its verdict first
    const verdict = /^(pass|FAIL|skip)( {2}.*)$/.exec(line)
    if (verdict !== null) {
        const [, word = '', rest = ''] = verdict
        return `${paint(word, word === 'pass' ? `${BOLD};${GREEN}` : word === 'FAIL' ? `${BOLD};${RED}` : DIM)}${rest}`
    }
    if (line.startsWith('Requests appear below') || line === 'Press Ctrl+C to stop.') {
        return paint(line, DIM)
    }
    // What the user copies: a command or a URL on a line of its own
    if (/^ {6}\S/.test(line)) {
        return paint(line, CYAN)
    }
    const label = /^[A-Z][A-Za-z]*(?: [A-Za-z]+)? +(?=\S)/.exec(line)?.[0]
    if (label !== undefined && label.length === LABEL_WIDTH) {
        const name = label.trimEnd()
        const value = line.slice(LABEL_WIDTH)
        const shown = name === 'Public URL' || name === 'Inspector' ? paint(value, CYAN) : value
        return `${paint(label, WARNING_LABELS.has(name) ? `${BOLD};${YELLOW}` : BOLD)}${shown}`
    }
    // An exchange: METHOD path status duration
    const exchange = /^(.* {2})(\d{3})( {2}\d+ms)$/.exec(line)
    if (exchange !== null) {
        const [, start = '', status = '', duration = ''] = exchange
        return `${start}${paint(status, statusColor(status))}${paint(duration, DIM)}`
    }
    return line
}

function statusColor(status: string): string {
    switch (status[0]) {
        case '5':
            return RED
        case '4':
            return YELLOW
        case '3':
            return CYAN
        default:
            return GREEN
    }
}

function paint(text: string, code: string): string {
    return `\u001b[${code}m${text}\u001b[0m`
}
