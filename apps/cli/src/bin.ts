#!/usr/bin/env node
import type { CapturedExchange } from '@hopwire/protocol'
import { openBrowser } from './browser.js'
import { main } from './main.js'
import { formatExchange } from './output.js'
import { promptHidden, promptLine } from './prompt.js'
import { copyToClipboard, replayThroughInspector, shortcutTarget, startShortcuts } from './shortcuts.js'
import { wantsColor } from './style.js'
import { LiveFeed } from './live.js'
import { STARTING, Spinner, TerminalScreen, hopFrames, terminalLook } from './terminal.js'
import { readVersion } from './version.js'

const argv = process.argv.slice(2)
const look = terminalLook(process.env)
const color = wantsColor(process.stdout, process.env)
const colorErrors = wantsColor(process.stderr, process.env)

// A command that runs a tunnel, not its help: only these get the spinner and the keys
const command = argv[0] ?? ''
const tunnel = command in STARTING && !argv.some((arg) => arg === '--help' || arg === '-h' || arg === '--version')
const keys = tunnel && process.stdin.isTTY === true && command !== 'connect'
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

// A tunnel's feed on a colour terminal: rows scroll above a status line that stays put
const live =
    tunnel && color && screen !== null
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

// Without the live feed (no colour), the newest exchange is still noted for the r key
let last: CapturedExchange | null = null
let markShown = false

await main({
    argv,
    env: process.env,
    print: (line) => {
        if (color && screen !== null && (versionOnly || line.startsWith('Logged in '))) {
            hop()
        }
        out(color && screen !== null ? (versionOnly ? screen.markBlock() : screen.render(line)) : line)
    },
    error: (line) => {
        quiet()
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
    started: (running) => {
        quiet()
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
                  process.stderr.write(`${screen.failure(message, hint)}\n`)
              }
            : undefined,
})
