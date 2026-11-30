import { safeText } from './body.js'

/**
 * A short summary of a server error page, so an agent reads the exception in a few lines and not in a megabyte of
 * HTML. Built from the text `hopwire_get_exchange` shows (JSON already redacted), never from anything else.
 */
export interface ErrorSummary {
    /** Which page format the summary came from */
    format: 'php-comment' | 'json' | 'express' | 'django' | 'text' | 'html'
    /** The exception class or error type, when the page names one */
    exception: string | null
    message: string | null
    /** Where it was thrown: "file:line" */
    location: string | null
    /** The first stack frames outside vendor and node_modules folders, or the first frames when there are none */
    appFrames: string[]
    /** How many stack frames the page lists in all */
    totalFrames: number
}

const MAX_MESSAGE_CHARS = 600
const MAX_FRAMES = 5
/** How far into a page the summary looks for the error */
const SCAN_CHARS = 64 * 1024
/** How far into a page the text fallback reads: error pages carry kilobytes of inline CSS before the first word */
const TEXT_SCAN_CHARS = 512 * 1024

/** The summary of an error response, or null when the text holds nothing recognisable. */
export function summarizeError(text: string, contentType: string | null): ErrorSummary | null {
    const head = text.slice(0, SCAN_CHARS)
    const type = (contentType ?? '').toLowerCase()
    const summary = type.includes('json') ? fromJson(text) : (fromJson(text) ?? fromHtml(head, text))
    if (summary === null) {
        return null
    }
    return {
        ...summary,
        exception: clean(summary.exception, 200),
        message: clean(summary.message, MAX_MESSAGE_CHARS),
        location: clean(summary.location, 300),
        appFrames: summary.appFrames.map((frame) => clean(frame, 300) ?? ''),
    }
}

function clean(value: string | null, max: number): string | null {
    if (value === null) {
        return null
    }
    const text = safeText(value.trim())
    return text.length > max ? `${text.slice(0, max)}…` : text
}

// ---- JSON: Laravel and Symfony debug output, RFC 9457 problem details, { error } and { message } ----

function fromJson(text: string): ErrorSummary | null {
    let body: unknown
    try {
        body = JSON.parse(text)
    } catch {
        return null
    }
    if (!isObject(body)) {
        return null
    }
    const nested = isObject(body.error) ? body.error : null
    const exception = string(body.exception) ?? string(body.class) ?? string(nested?.type) ?? string(body.title)
    const message =
        string(body.message) ??
        string(body.detail) ??
        string(nested?.message) ??
        string(body.error) ??
        string(body.error_description)
    if (exception === null && message === null) {
        return null
    }
    const file = string(body.file)
    const line = typeof body.line === 'number' || typeof body.line === 'string' ? String(body.line) : null
    const frames = jsonFrames(body.trace ?? nested?.trace ?? body.stack ?? nested?.stack)
    return {
        format: 'json',
        exception,
        message,
        location: file === null ? null : line === null ? file : `${file}:${line}`,
        appFrames: pickFrames(frames),
        totalFrames: frames.length,
    }
}

function jsonFrames(trace: unknown): string[] {
    if (typeof trace === 'string') {
        return stackLines(trace)
    }
    if (!Array.isArray(trace)) {
        return []
    }
    return trace.flatMap((frame): string[] => {
        if (typeof frame === 'string') {
            return [frame]
        }
        if (!isObject(frame)) {
            return []
        }
        const where = string(frame.file) === null ? '[internal]' : `${string(frame.file)}:${String(frame.line ?? '?')}`
        const call = `${string(frame.class) ?? ''}${string(frame.type) ?? ''}${string(frame.function) ?? ''}`
        return [call === '' ? where : `${where} ${call}()`]
    })
}

// ---- HTML ----

/**
 * The known page formats first, then what any framework's page shows a reader (the exception name and the
 * file:line locations in its visible text), then the title.
 */
function fromHtml(head: string, text: string): ErrorSummary | null {
    return (
        fromPhpComment(head) ??
        fromExpress(head) ??
        fromDjango(head) ??
        fromVisibleText(text.slice(0, TEXT_SCAN_CHARS)) ??
        fromTitle(head)
    )
}

/** Laravel's and Symfony's HTML error pages begin with a comment that holds the exception and its trace. */
function fromPhpComment(html: string): ErrorSummary | null {
    const comment = /<!--\s*([\s\S]*?)-->/.exec(html)?.[1]
    if (comment === undefined) {
        return null
    }
    const text = decodeEntities(comment)
    const head = /^([A-Za-z_\\][\w\\]*): ([\s\S]*?) in file (\S+) on line (\d+)/.exec(text)
    if (head === null) {
        return null
    }
    const frames = text
        .split('\n')
        .map((line) => /^#\d+ (.+)$/.exec(line.trim())?.[1])
        .filter((line): line is string => line !== undefined)
    return {
        format: 'php-comment',
        exception: head[1] ?? null,
        message: head[2] ?? null,
        location: `${head[3]}:${head[4]}`,
        appFrames: pickFrames(frames),
        totalFrames: frames.length,
    }
}

/** Express's default error handler: the stack in a <pre>, lines joined with <br>. */
function fromExpress(html: string): ErrorSummary | null {
    const pre = /<pre>([\s\S]*?)<\/pre>/i.exec(html)?.[1]
    if (pre === undefined) {
        return null
    }
    const text = decodeEntities(pre.replace(/<br\s*\/?>/gi, '\n'))
    const first = /^([A-Za-z_$][\w$.]*(?:Error|Exception)): ?(.*)$/m.exec(text.trim())
    if (first === null) {
        return null
    }
    const frames = stackLines(text)
    return {
        format: 'express',
        exception: first[1] ?? null,
        message: first[2] ?? null,
        location: frames[0] ?? null,
        appFrames: pickFrames(frames),
        totalFrames: frames.length,
    }
}

/** Django's debug page. */
function fromDjango(html: string): ErrorSummary | null {
    const value = /<pre class="exception_value">([\s\S]*?)<\/pre>/i.exec(html)?.[1]
    if (value === undefined) {
        return null
    }
    const title = titleOf(html)
    const where = /<th[^>]*>Exception Location:<\/th>\s*<td>([\s\S]*?)<\/td>/i.exec(html)?.[1]
    return {
        format: 'django',
        exception: title === null ? null : (/^(\S+) at /.exec(title)?.[1] ?? null),
        message: decodeEntities(value),
        location: where === undefined ? null : stripTags(where),
        appFrames: [],
        totalFrames: 0,
    }
}

/**
 * Any page or plain text, whatever the framework: the visible text (scripts, styles and tags removed) read for the
 * first exception or error name (TypeError, ErrorException, java.lang.NullPointerException, KeyError) and for source
 * locations in the forms stack traces print them (file.php:25, file.js:26:28, File "app.py", line 12, Foo.cs:line 42,
 * Foo.java:42). Null when the text names neither, so a page without an error falls through to its title.
 */
function fromVisibleText(page: string): ErrorSummary | null {
    const text = visibleText(page)
    const exception = EXCEPTION_NAME.exec(text)
    const frames = locations(text)
    if (exception === null && frames.length === 0) {
        return null
    }
    const start = exception?.index ?? 0
    return {
        format: 'text',
        exception: exception?.[1] ?? null,
        message: text.slice(start, start + MAX_MESSAGE_CHARS * 2),
        location: frames[0] ?? null,
        appFrames: pickFrames(frames),
        totalFrames: frames.length,
    }
}

/** A class name ending in Exception or Error, optionally qualified (App\\Foo, java.lang.Foo, Foo::Bar) */
const EXCEPTION_NAME = /(?<![\w$\\.:])((?:[A-Za-z_][\w$]*(?:\\|\.|::))*[A-Z][\w$]*(?:Exception|Error))\b/

const SOURCE_EXTENSION =
    'php|phtml|m?js|cjs|tsx?|jsx|mts|cts|py|rb|erb|go|java|kt|scala|groovy|cs|cshtml|razor|fs|vb|ex|exs|erl|rs|swift|dart|c|cc|cpp|h|hpp|lua|pl|pm|twig|vue|svelte|astro'

/** file.ext followed by a line number: ":25" (also " :25", as separate HTML elements leave it), "(25)", '", line 25', ", line 25", ":line 25" */
const LOCATION = new RegExp(
    `((?:[A-Za-z]:)?[\\w@~.\\-/\\\\]*[\\w-]\\.(?:${SOURCE_EXTENSION}))(?:\\s?:(\\d+)|\\((\\d+)\\)|"?, line (\\d+)|:line (\\d+))`,
    'g'
)

/** The source locations of a text in order of appearance, each once, as "file:line". */
function locations(text: string): string[] {
    const seen = new Set<string>()
    for (const match of text.matchAll(LOCATION)) {
        const line = match[2] ?? match[3] ?? match[4] ?? match[5]
        if (match[1] !== undefined && line !== undefined) {
            seen.add(`${match[1]}:${line}`)
        }
    }
    return [...seen]
}

/**
 * What a reader of the page sees: no scripts, styles, comments or head, tags removed with their quoted attributes.
 * Text that is not HTML (a plain stack trace, where "<anonymous>" is not a tag) is only folded onto one line.
 */
function visibleText(html: string): string {
    if (!/<(!doctype|html|body|div|p|pre|h1)\b/i.test(html.slice(0, SCAN_CHARS))) {
        return html.replace(/\s+/g, ' ').trim()
    }
    return decodeEntities(
        html
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/<(script|style|svg|template|noscript|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
            // a quoted attribute may hold ">" (Alpine's x-data, inline handlers)
            .replace(/<\/?[A-Za-z!][^>"']*(?:(?:"[^"]*"|'[^']*')[^>"']*)*>/g, ' ')
    )
        .replace(/\s+/g, ' ')
        .trim()
}

/** Any other page: its title and first heading. */
function fromTitle(html: string): ErrorSummary | null {
    const title = titleOf(html)
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]
    const heading = h1 === undefined ? null : stripTags(h1)
    if (title === null && (heading === null || heading === '')) {
        return null
    }
    return {
        format: 'html',
        exception: null,
        message:
            heading !== null && heading !== '' && heading !== title
                ? `${title ?? ''}${title ? ': ' : ''}${heading}`
                : title,
        location: null,
        appFrames: [],
        totalFrames: 0,
    }
}

function titleOf(html: string): string | null {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]
    if (title === undefined) {
        return null
    }
    const text = stripTags(title)
    return text === '' ? null : text
}

// ---- helpers ----

/** The "at ..." lines of a JavaScript stack. */
function stackLines(stack: string): string[] {
    return stack
        .split('\n')
        .map((line) => /^\s*at (.+)$/.exec(line)?.[1]?.trim())
        .filter((line): line is string => line !== undefined)
}

const LIBRARY_FRAME =
    /(^|[\s(\\/])(vendor|node_modules|site-packages|dist-packages|gems)[\\/]|[\\/]go[\\/]pkg[\\/]mod[\\/]|^node:|\(node:|\[internal\]/

function pickFrames(frames: string[]): string[] {
    const own = frames.filter((frame) => !LIBRARY_FRAME.test(frame))
    return (own.length > 0 ? own : frames).slice(0, MAX_FRAMES)
}

function stripTags(html: string): string {
    return decodeEntities(html.replace(/<[^>]*>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim()
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decodeEntities(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
        if (name.startsWith('#x') || name.startsWith('#X')) {
            return codePoint(Number.parseInt(name.slice(2), 16)) ?? entity
        }
        if (name.startsWith('#')) {
            return codePoint(Number.parseInt(name.slice(1), 10)) ?? entity
        }
        return ENTITIES[name.toLowerCase()] ?? entity
    })
}

function codePoint(value: number): string | null {
    return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : null
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function string(value: unknown): string | null {
    return typeof value === 'string' && value.trim() !== '' ? value : null
}
