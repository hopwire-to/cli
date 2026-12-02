#!/usr/bin/env node
import type { CapturedExchange } from '@hopwire/protocol'
import type { Running } from './cli.js'
import type { SettingsAccess } from './settings.js'
import { openBrowser } from './browser.js'
import { main, type Restart } from './main.js'
import { formatExchange } from './output.js'
import { promptHidden, promptLine } from './prompt.js'
import { copyToClipboard, replayThroughInspector, shortcutTarget, startShortcuts } from './shortcuts.js'
import { wantsColor } from './style.js'
import { LiveFeed } from './live.js'
import { STARTING, Spinner, TerminalScreen, hopFrames, terminalLook } from './terminal.js'
import { readVersion } from './version.js'
import { App } from './tui/app.js'
import { Facts, tunnelInfo } from './tui/model.js'
import { Screen } from './tui/screen.js'

const argv = process.argv.slice(2)
const look = terminalLook(process.env)
// --plain: the lines a pipe gets, on a terminal too. No colour, no keys, nothing redrawn
const plain = argv.includes('--plain')
const color = !plain && wantsColor(process.stdout, process.env)
const colorErrors = !plain && wantsColor(process.stderr, process.env)

// A command that runs a tunnel, not its help: only these get the spinner and the keys
const command = argv[0] ?? ''
const tunnel = command in STARTING && !argv.some((arg) => arg === '--help' || arg === '-h' || arg === '--version')
const keys = tunnel && !plain && process.stdin.isTTY === true && command !== 'connect'
// hopwire --version on a terminal shows the mark beside the version; a script reading it gets the bare version
const versionOnly = argv.length === 1 && argv[0] === '--version'

const screen =
    color || colorErrors
        ? new TerminalScreen({
              look,
              width: () => process.stdout.columns ?? 100,
              version: readVersion(),
              shortcuts: keys,
          })
        : null

// Cleared before anything else is written: a prompt, a line, a failure
const spinner =
    tunnel && colorErrors && screen !== null ? new Spinner(process.stderr, look, `${STARTING[command] ?? ''}...`) : null
spinner?.start()
const quiet = (): void => spinner?.stop()

// On a terminal with a keyboard http, up and watch take the whole window once they run: the full-screen view.
// Until then their lines are kept, not shown; a start that fails prints them as before
const fullScreen = keys && color && process.stdout.isTTY === true
const facts = fullScreen ? new Facts() : null
let app: App | null = null
/** The Settings tab is starting the tunnel again */
let restarting = false
let held: Array<{ error: boolean; line: string }> | null = fullScreen ? [] : null
/** What was written to standard error while the view ran, with its time: shown again after it is gone */
const problems: Array<{ at: number; line: string }> = []
const release = (): void => {
    if (held !== null) {
        const lines = held
        held = null
        for (const { error, line } of lines) {
            ;(error ? process.stderr : process.stdout).write(`${line}\n`)
        }
    }
}
// A start that was stopped or failed never opened the view: its lines are shown as they would have been
process.once('exit', release)

// A tunnel's feed on a colour terminal without a keyboard: rows scroll above a status line that stays put
const live =
    tunnel && color && !fullScreen && screen !== null
        ? new LiveFeed(screen, process.stdout, () => process.stdout.columns ?? 100)
        : null
process.once('exit', () => live?.stop())

const out = (text: string): void => {
    quiet()
    if (live === null) {
        process.stdout.write(`${text}\n`)
    } else {
        live.write(text)
    }
}

/**
 * The rabbit hops into its place once, about a third of a second, before the mark is drawn: on --version and after a
 * login. Not on CI, and never where there is no colour. The wait blocks the process on purpose: nothing else runs yet.
 */
const hop = (): void => {
    if (!color || process.env.CI !== undefined) {
        return
    }
    const pause = new Int32Array(new SharedArrayBuffer(4))
    const height = 6
    for (const frame of hopFrames(look)) {
        process.stdout.write(`${frame}\n`)
        Atomics.wait(pause, 0, 0, 60)
        // Back to the first line of the frame, and away with it
        process.stdout.write(`\u001b[${height}A\r\u001b[J`)
    }
}

/**
 * Opens the full-screen view for a tunnel that runs: the terminal goes into raw mode and the alternate screen, and
 * both are given back when the process exits, however it does.
 */
function openView(
    info: NonNullable<ReturnType<typeof tunnelInfo>>,
    known: Facts,
    running: Running,
    restart: Restart
): App {
    let rowWidth = 100
    const rows = new TerminalScreen({ look, width: () => rowWidth, version: readVersion(), shortcuts: false })
    const settingsOf = (tunnel: Running): SettingsAccess | null =>
        tunnel.kind === 'http' || tunnel.kind === 'up' ? (tunnel.settings ?? null) : null
    const signatures = (tunnel: Running): void => {
        if ((tunnel.kind === 'http' || tunnel.kind === 'up') && tunnel.webhookSecrets !== undefined) {
            rows.checkSignatures(tunnel.webhookSecrets)
        }
    }
    signatures(running)
    const dataDir = argv.findIndex((arg) => arg === '--data-dir' || arg.startsWith('--data-dir='))
    const dataDirValue =
        dataDir < 0
            ? null
            : (argv[dataDir] ?? '').includes('=')
              ? (argv[dataDir] ?? '').split('=')[1]
              : argv[dataDir + 1]
    const view = new Screen(process.stdout, () => opened.draw())
    const opened = new App(view, {
        version: readVersion(),
        info,
        facts: known,
        extraArgs: dataDirValue === null || dataDirValue === undefined ? '' : ` --data-dir ${dataDirValue}`,
        ui: {
            look,
            row: (entry, width) => {
                rowWidth = width
                return rows.row(entry.exchange, entry.label)
            },
            signature: (entry) => rows.signatureOf(entry.exchange),
            now: Date.now,
        },
        actions: {
            openBrowser: (url) => openBrowser(url),
            copy: (text) => copyToClipboard(text, (escape) => view.control(escape)),
            replay: replayThroughInspector,
            fetchJson: async (url) => {
                const response = await fetch(url)
                if (!response.ok) {
                    throw new Error(`the inspector answered ${response.status}`)
                }
                return response.json()
            },
            interrupt: () => process.kill(process.pid, 'SIGINT'),
            applySettings: async (settings) => {
                restarting = true
                known.reset()
                try {
                    const { running: now, problem } = await restart(settings)
                    signatures(now)
                    return { info: tunnelInfo(now) ?? info, access: settingsOf(now), problem }
                } finally {
                    known.start()
                    restarting = false
                }
            },
        },
        settings: settingsOf(running),
    })
    known.start()
    held = null
    const input = process.stdin
    const onData = (chunk: string): void => opened.input(chunk)
    input.setRawMode(true)
    input.setEncoding('utf8')
    input.resume()
    input.on('data', onData)
    let closed = false
    const close = (): void => {
        if (closed) {
            return
        }
        closed = true
        input.off('data', onData)
        input.setRawMode(false)
        input.pause()
        view.stop()
        // The window of the shell is back: what ran, and what went wrong at the end
        process.stdout.write(`${opened.summary().join('\n')}\n`)
        for (const problem of problems) {
            if (Date.now() - problem.at < 3000) {
                process.stderr.write(`${problem.line}\n`)
            }
        }
    }
    process.once('exit', close)
    // A crash prints its trace after this: on the window of the shell, not on the view that is about to go
    process.once('uncaughtExceptionMonitor', close)
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.on(signal, () => opened.stopping())
    }
    view.start()
    opened.draw()
    return opened
}

// Without the live feed (no colour), the newest exchange is still noted for the r key
let last: CapturedExchange | null = null
let markShown = false

await main({
    argv,
    env: process.env,
    print: (line) => {
        if (app !== null) {
            // The lines of a tunnel that is starting again are its facts, as at the first start
            if (restarting && facts !== null) {
                facts.line(line)
            } else {
                app.line(line)
            }
            return
        }
        if (held !== null && facts !== null && screen !== null) {
            quiet()
            facts.line(line)
            held.push({ error: false, line: screen.render(line) })
            return
        }
        if (color && screen !== null && (versionOnly || line.startsWith('Logged in '))) {
            hop()
        }
        out(color && screen !== null ? (versionOnly ? screen.markBlock() : screen.render(line)) : line)
    },
    error: (line) => {
        quiet()
        if (app !== null) {
            if (restarting && facts !== null) {
                // A notice of the start, as at the first one; a start that failed reports itself to the view
                facts.note(line)
                return
            }
            problems.push({ at: Date.now(), line })
            app.problem(line)
            return
        }
        // A notice while the tunnel starts: kept with the lines of the start, and on record in the Status tab
        if (held !== null && facts !== null) {
            facts.note(line)
            held.push({ error: true, line })
            return
        }
        const write = (): unknown => process.stderr.write(`${line}\n`)
        if (live === null) {
            write()
        } else {
            live.around(write)
        }
    },
    on: (signal, listener) => process.on(signal, listener),
    exit: (code) => process.exit(code),
    // Opened only when a command reads it
    input: () => process.stdin,
    // Only a terminal can be asked without showing the answer
    promptSecret: process.stdin.isTTY
        ? (question, stop) => {
              quiet()
              return promptHidden(question, process.stdin, process.stderr, stop)
          }
        : undefined,
    // hopwire init asks its questions on standard error, so standard output keeps the lines of the result
    promptLine: process.stdin.isTTY
        ? (question, stop) => {
              quiet()
              // hopwire init: the mark above its first question
              if (colorErrors && screen !== null && !markShown) {
                  markShown = true
                  process.stderr.write(`${screen.markBlock()}\n\n`)
              }
              return promptLine(question, process.stdin, process.stderr, stop)
          }
        : undefined,
    // hopwire login opens its sign-in page; the URL is printed too
    openBrowser: (url) => openBrowser(url),
    // A row of columns on a colour terminal; the plain line otherwise, still noted for the r key
    exchange:
        color || keys
            ? (exchange, label = '') => {
                  quiet()
                  if (app !== null) {
                      app.exchange(exchange, label)
                      return
                  }
                  if (exchange.source !== 'replay') {
                      last = exchange
                  }
                  if (live !== null) {
                      live.exchange(exchange, label)
                  } else {
                      out(
                          color && screen !== null ? screen.row(exchange, label) : `${label}${formatExchange(exchange)}`
                      )
                  }
              }
            : undefined,
    started: (running, restart) => {
        quiet()
        const info = fullScreen && facts !== null ? tunnelInfo(running) : null
        if (info !== null && facts !== null) {
            app = openView(info, facts, running, restart)
            return
        }
        release()
        const target = shortcutTarget(running)
        // The signing secrets named on the command line or in hopwire.yaml: webhook rows show their signature
        if (
            screen !== null &&
            (running.kind === 'http' || running.kind === 'up') &&
            running.webhookSecrets !== undefined
        ) {
            screen.checkSignatures(running.webhookSecrets)
        }
        if (target !== null) {
            live?.start()
        }
        if (!keys || target === null) {
            return
        }
        const say = (text: string, problem = false): void =>
            out(color && screen !== null ? screen.say(text, problem) : text)
        startShortcuts(process.stdin, {
            target,
            lastExchange: () => (live === null ? last : live.target()),
            move: live === null ? undefined : (step) => live.move(step),
            unpick: live === null ? undefined : () => live.unpick(),
            details: live === null ? undefined : () => live.details(target.inspectorUrl !== null),
            say,
            openBrowser: (url) => openBrowser(url),
            copy: (text) => copyToClipboard(text, (escape) => process.stdout.write(escape)),
            replay: replayThroughInspector,
            // The same way out as Ctrl+C in a terminal that is not in raw mode: the supervisor's shutdown
            interrupt: () => process.kill(process.pid, 'SIGINT'),
        })
    },
    failure:
        colorErrors && screen !== null
            ? (message, hint) => {
                  quiet()
                  release()
                  process.stderr.write(`${screen.failure(message, hint)}\n`)
              }
            : undefined,
})
