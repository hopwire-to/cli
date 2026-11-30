#!/usr/bin/env node
import { openBrowser } from './browser.js'
import { main } from './main.js'
import { promptHidden, promptLine } from './prompt.js'
import { decorate, wantsColor } from './style.js'

const color = wantsColor(process.stdout, process.env)

await main({
    argv: process.argv.slice(2),
    env: process.env,
    print: (line) => process.stdout.write(`${color ? decorate(line) : line}\n`),
    error: (line) => process.stderr.write(`${line}\n`),
    on: (signal, listener) => process.on(signal, listener),
    exit: (code) => process.exit(code),
    // Opened only when a command reads it
    input: () => process.stdin,
    // Only a terminal can be asked without showing the answer
    promptSecret: process.stdin.isTTY
        ? (question, stop) => promptHidden(question, process.stdin, process.stderr, stop)
        : undefined,
    // hopwire init asks its questions on standard error, so standard output keeps the lines of the result
    promptLine: process.stdin.isTTY
        ? (question, stop) => promptLine(question, process.stdin, process.stderr, stop)
        : undefined,
    // hopwire login opens its sign-in page; the URL is printed too
    openBrowser: (url) => openBrowser(url),
})
