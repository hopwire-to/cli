import { spawn } from 'node:child_process'
import type { CapturedExchange } from '@hopwire/protocol'
import type { Running } from './cli.js'
import { mainPublicUrl } from './output.js'

/** What the keys of a running tunnel act on. */
export interface ShortcutTarget {
    /** The inspector with the access key of the run; null with --no-inspect */
    inspectorUrl: string | null
    /** The URL to give out (the first custom host, else the edge's); null when nothing is public */
    publicUrl: string | null
}

/** The keys act on tunnels that show exchanges: http, up and watch. Connect and mcp keep the terminal as it is. */
export function shortcutTarget(running: Running): ShortcutTarget | null {
    switch (running.kind) {
        case 'http':
            return { inspectorUrl: running.inspectorUrl, publicUrl: running.publicUrl }
        case 'up': {
            const published = running.services.find((service) => service.publicUrl !== null)
            return {
                inspectorUrl: running.inspectorUrl,
                publicUrl: published === undefined ? null : mainPublicUrl(published.publicUrl, published.customDomains),
            }
        }
        case 'watch':
            return { inspectorUrl: running.inspectorUrl, publicUrl: null }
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
    /** The newest exchange that came in (replays left out); null before the first */
    lastExchange: () => CapturedExchange | null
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
        for (const key of chunk) {
            switch (key) {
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
                    say('o open the inspector, c copy the public URL, r replay the last request, q quit')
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
