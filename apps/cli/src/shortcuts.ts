import { spawn } from 'node:child_process'
import type { CapturedExchange } from '@hopwire/protocol'
import type { Running } from './cli.js'
import { curlCommand } from './curl.js'
import { mainPublicUrl, printable } from './output.js'

/** What the keys of a running tunnel act on. */
export interface ShortcutTarget {
    /** The inspector with the access key of the run; null with --no-inspect */
    inspectorUrl: string | null
    /** The URL to give out (the first custom host, else the edge's); null when nothing is public */
    publicUrl: string | null
    /** Where a copied curl command sends a request of a service: its entry point, or the replay target of watch */
    entry: (serviceName: string) => string | null
}

/** The keys act on tunnels that show exchanges: http, up and watch. Connect and mcp keep the terminal as it is. */
export function shortcutTarget(running: Running): ShortcutTarget | null {
    switch (running.kind) {
        case 'http':
            return { inspectorUrl: running.inspectorUrl, publicUrl: running.publicUrl, entry: () => running.url }
        case 'up': {
            const published = running.services.find((service) => service.publicUrl !== null)
            return {
                inspectorUrl: running.inspectorUrl,
                publicUrl: published === undefined ? null : mainPublicUrl(published.publicUrl, published.customDomains),
                entry: (name) => running.services.find((service) => service.name === name)?.url ?? null,
            }
        }
        case 'watch':
            return { inspectorUrl: running.inspectorUrl, publicUrl: null, entry: () => running.replayTarget }
        default:
            return null
    }
}

/** The part of a terminal's input the keys use; `process.stdin` is one. */
export interface KeyInput {
    isTTY?: boolean
    setRawMode?(mode: boolean): unknown
    setEncoding(encoding: BufferEncoding): unknown
    resume(): unknown
    pause(): unknown
    on(event: 'data', listener: (chunk: string) => void): unknown
    off(event: 'data', listener: (chunk: string) => void): unknown
}

export interface ShortcutActions {
    target: ShortcutTarget
    /** The exchange r, Enter and i act on: the row picked with the arrows, else the newest that came in */
    lastExchange: () => CapturedExchange | null
    /** Moves the pick a row up (-1) or down (+1) */
    move?: (step: -1 | 1) => void
    /** Follows the newest row again */
    unpick?: () => void
    /** Unfolds the picked row under the feed; false when there is none yet */
    details?: () => boolean
    /** Tells the user what a key did; `problem` when it could not */
    say: (text: string, problem?: boolean) => void
    openBrowser: (url: string) => boolean
    copy: (text: string) => Promise<'copied' | 'terminal'>
    /** Sends an exchange again through the inspector; resolves with the reason when it could not */
    replay: (inspectorUrl: string, exchange: CapturedExchange) => Promise<string | null>
    /** Stops the process as Ctrl+C would */
    interrupt: () => void
}

const CTRL_C = '\u0003'

/** The keys in a chunk of terminal input: an arrow arrives as one escape sequence, Escape alone as ESC. */
export function keysOf(chunk: string): string[] {
    const keys: string[] = []
    for (let index = 0; index < chunk.length;) {
        // eslint-disable-next-line no-control-regex -- an escape sequence starts with ESC
        const sequence = /^\u001b\[[0-9;]*[A-Za-z~]/.exec(chunk.slice(index))
        if (sequence !== null) {
            keys.push(sequence[0])
            index += sequence[0].length
        } else {
            keys.push(chunk[index] ?? '')
            index += 1
        }
    }
    return keys
}

/** What ? lists. */
export const KEYS_HELP =
    '\u2191\u2193 pick a request, enter shows it, i opens it in the inspector, r replays it, y copies it as curl, o inspector, c copy the public URL, q quit'

/**
 * Reads single keys while a tunnel runs: o opens the inspector, c copies the public URL, r replays the newest
 * request, q and Ctrl+C stop. The terminal is put in raw mode for it, so Ctrl+C reaches here as a key and is turned
 * into the same SIGINT as before. Returns what gives the terminal back.
 */
export function startShortcuts(input: KeyInput, actions: ShortcutActions): () => void {
    if (input.isTTY !== true || input.setRawMode === undefined) {
        return () => {}
    }
    const setRawMode = input.setRawMode.bind(input)
    const { target, say } = actions

    const onData = (chunk: string): void => {
        for (const key of keysOf(chunk)) {
            switch (key) {
                case '\u001b[A':
                    actions.move?.(-1)
                    break
                case '\u001b[B':
                    actions.move?.(1)
                    break
                case '\u001b':
                    actions.unpick?.()
                    break
                case '\r':
                case '\n':
                    if (actions.details !== undefined && !actions.details()) {
                        say('No request has come in yet.', true)
                    }
                    break
                case 'y': {
                    const picked = actions.lastExchange()
                    const base = picked === null ? null : target.entry(picked.serviceName)
                    if (picked === null) {
                        say('No request has come in yet.', true)
                    } else if (base === null) {
                        say('There is nowhere on this machine to send it: start with --replay-target.', true)
                    } else {
                        const copy = curlCommand(picked, base)
                        void actions.copy(copy.command).then((how) => {
                            const notes = [
                                ...(copy.credentials.length > 0
                                    ? [`it carries ${copy.credentials.join(', ')}; mind where you paste it`]
                                    : []),
                                ...(copy.bodyLeftOut === null ? [] : [`no body: ${copy.bodyLeftOut}`]),
                            ]
                            say(
                                `${how === 'copied' ? 'Copied' : 'Sent to the clipboard of the terminal:'} curl for ${printable(picked.request.method)} ${printable(picked.request.path)} to ${base}${notes.length > 0 ? ` (${notes.join('; ')})` : ''}`
                            )
                        })
                    }
                    break
                }
                case 'i': {
                    const picked = actions.lastExchange()
                    if (target.inspectorUrl === null) {
                        say('There is no inspector in this run (--no-inspect).', true)
                    } else if (picked === null) {
                        say('No request has come in yet.', true)
                    } else {
                        // The inspector opens the exchange named after the #; the fragment never leaves the browser
                        const url = `${target.inspectorUrl}/#exchange=${encodeURIComponent(picked.id)}`
                        if (!actions.openBrowser(url)) {
                            say(`Open ${url} in your browser.`)
                        }
                    }
                    break
                }
                case CTRL_C:
                case 'q':
                    actions.interrupt()
                    return
                case 'o':
                    if (target.inspectorUrl === null) {
                        say('There is no inspector in this run (--no-inspect).', true)
                    } else if (actions.openBrowser(`${target.inspectorUrl}/`)) {
                        say('Opened the inspector in your browser.')
                    } else {
                        say(`Open ${target.inspectorUrl}/ in your browser.`)
                    }
                    break
                case 'c':
                    if (target.publicUrl === null) {
                        say('This tunnel has no public URL.', true)
                    } else {
                        const url = target.publicUrl
                        void actions
                            .copy(url)
                            .then((how) =>
                                say(how === 'copied' ? `Copied ${url}` : `Sent ${url} to the clipboard of the terminal`)
                            )
                    }
                    break
                case 'r': {
                    const last = actions.lastExchange()
                    if (target.inspectorUrl === null) {
                        say('Replay needs the inspector; this run has none (--no-inspect).', true)
                    } else if (last === null) {
                        say('No request has come in yet.', true)
                    } else {
                        void actions.replay(target.inspectorUrl, last).then((problem) => {
                            if (problem !== null) {
                                say(`Replay failed: ${problem}`, true)
                            }
                        })
                    }
                    break
                }
                case '?':
                case 'h':
                    say(KEYS_HELP)
                    break
                default:
                    break
            }
        }
    }

    setRawMode(true)
    input.setEncoding('utf8')
    input.resume()
    input.on('data', onData)
    const restore = (): void => {
        input.off('data', onData)
        setRawMode(false)
        input.pause()
        process.off('exit', restore)
    }
    process.once('exit', restore)
    return restore
}

/**
 * Sends a request of the log again through the inspector of this run, as its Replay button does. The new exchange
 * shows up as a row of its own; only a refusal comes back here, as the inspector's sentence.
 */
export async function replayThroughInspector(inspectorUrl: string, exchange: CapturedExchange): Promise<string | null> {
    try {
        const response = await fetch(`${inspectorUrl}/api/replay/${encodeURIComponent(exchange.id)}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
        })
        if (response.ok) {
            await response.arrayBuffer()
            return null
        }
        const answer: unknown = await response.json().catch(() => null)
        return typeof answer === 'object' &&
            answer !== null &&
            'message' in answer &&
            typeof answer.message === 'string'
            ? answer.message
            : `the inspector answered ${response.status}`
    } catch {
        return 'the inspector did not answer'
    }
}

/**
 * Puts a text on the clipboard with the tool of the operating system (pbcopy, clip, wl-copy, xclip). Without one, or
 * over SSH, it asks the terminal to do it (OSC 52), which most terminals do; the answer says which way it went.
 */
export async function copyToClipboard(
    text: string,
    writeTerminal: (escape: string) => void,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform
): Promise<'copied' | 'terminal'> {
    const command = clipboardCommand(env, platform)
    if (command !== null && (await pipeTo(command, text))) {
        return 'copied'
    }
    writeTerminal(`\u001b]52;c;${Buffer.from(text).toString('base64')}\u0007`)
    return 'terminal'
}

function clipboardCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): [string, string[]] | null {
    if (platform === 'darwin') {
        return env.SSH_CONNECTION ? null : ['pbcopy', []]
    }
    if (platform === 'win32') {
        return ['clip', []]
    }
    if (env.WAYLAND_DISPLAY) {
        return ['wl-copy', []]
    }
    return env.DISPLAY ? ['xclip', ['-selection', 'clipboard']] : null
}

/** Runs a command with the text on its standard input; true when it exited with 0. Never through a shell. */
function pipeTo([command, args]: [string, string[]], text: string): Promise<boolean> {
    return new Promise((resolve) => {
        try {
            const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] })
            child.on('error', () => resolve(false))
            child.on('close', (code) => resolve(code === 0))
            child.stdin.on('error', () => {})
            child.stdin.end(text)
        } catch {
            resolve(false)
        }
    })
}
