#!/usr/bin/env node
import type { CapturedExchange } from '@hopwire/protocol'
import { openBrowser } from './browser.js'
import { main } from './main.js'
import { formatExchange } from './output.js'
import { promptHidden, promptLine } from './prompt.js'
import { copyToClipboard, replayThroughInspector, shortcutTarget, startShortcuts } from './shortcuts.js'
import { wantsColor } from './style.js'
import { STARTING, Spinner, TerminalScreen, terminalLook } from './terminal.js'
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

const out = (text: string): void => {
    quiet()
    process.stdout.write(`${text}\n`)
}

// The newest exchange that came in, for the r key; a replay is not one, so r keeps sending the same request
let last: CapturedExchange | null = null
let markShown = false

await main({
    argv,
    env: process.env,
    print: (line) => out(color && screen !== null ? (versionOnly ? screen.markBlock() : screen.render(line)) : line),
    error: (line) => {
        quiet()
        process.stderr.write(`${line}\n`)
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
                  if (exchange.source !== 'replay') {
                      last = exchange
                  }
                  out(color && screen !== null ? screen.row(exchange, label) : `${label}${formatExchange(exchange)}`)
              }
            : undefined,
    started: (running) => {
        quiet()
        const target = shortcutTarget(running)
        if (!keys || target === null) {
            return
        }
        const say = (text: string, problem = false): void =>
            out(color && screen !== null ? screen.say(text, problem) : text)
        startShortcuts(process.stdin, {
            target,
            lastExchange: () => last,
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
