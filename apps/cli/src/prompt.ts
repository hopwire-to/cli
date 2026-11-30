import { HopwireError } from './errors.js'

/** The part of a terminal's input the prompt uses; `process.stdin` is one. */
export interface PromptInput {
    isTTY?: boolean
    setRawMode?(mode: boolean): unknown
    setEncoding(encoding: BufferEncoding): unknown
    resume(): unknown
    pause(): unknown
    on(event: 'data', listener: (chunk: string) => void): unknown
    off(event: 'data', listener: (chunk: string) => void): unknown
}

/** Where the question goes; `process.stderr` is one. */
export interface PromptOutput {
    write(text: string): unknown
}

const CTRL_C = '\u0003'
const CTRL_D = '\u0004'
const ESCAPE = '\u001b'
const BACKSPACE = new Set(['\u007f', '\b'])

/**
 * Asks a question on the terminal and reads the answer without showing it: nothing that is typed or pasted is
 * echoed, so a token does not end up on the screen or in the scrollback. Enter ends the answer; Ctrl-C and Ctrl-D
 * cancel. Without a terminal there is nobody to ask, and the returned promise rejects.
 *
 * `signal` stops the question from outside (the process was told to stop): the terminal is given back at once and
 * the promise rejects with the reason of the signal.
 */
export function promptHidden(
    question: string,
    input: PromptInput,
    output: PromptOutput,
    signal?: AbortSignal
): Promise<string> {
    if (input.isTTY !== true || input.setRawMode === undefined) {
        return Promise.reject(new HopwireError('There is no terminal to ask on.'))
    }
    if (signal?.aborted) {
        return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('The question was stopped'))
    }
    const setRawMode = input.setRawMode.bind(input)

    return new Promise<string>((resolve, reject) => {
        let answer = ''

        const finish = (settle: () => void): void => {
            input.off('data', onData)
            signal?.removeEventListener('abort', onAbort)
            setRawMode(false)
            input.pause()
            output.write('\n')
            settle()
        }

        const onAbort = (): void => {
            finish(() =>
                reject(signal?.reason instanceof Error ? signal.reason : new Error('The question was stopped'))
            )
        }

        const onData = (chunk: string): void => {
            // A paste arrives as one chunk; a line end inside it ends the answer
            for (const character of chunk) {
                if (character === '\r' || character === '\n') {
                    finish(() => resolve(answer))
                    return
                }
                if (character === CTRL_C || character === CTRL_D) {
                    finish(() => reject(new HopwireError('Cancelled; nothing was stored.')))
                    return
                }
                if (BACKSPACE.has(character)) {
                    answer = answer.slice(0, -1)
                } else if (character >= ' ') {
                    answer += character
                }
            }
        }

        input.setEncoding('utf8')
        // Raw mode: the terminal neither echoes nor waits for a whole line. It is switched on before the question
        // is shown, so an answer that is pasted the moment the question appears is not echoed either
        setRawMode(true)
        output.write(question)
        input.resume()
        input.on('data', onData)
        signal?.addEventListener('abort', onAbort, { once: true })
    })
}

/**
 * Asks a question on the terminal and reads one line, shown as it is typed (hopwire init). Enter ends the answer;
 * Backspace takes back a character; an arrow or another key that sends an escape sequence is ignored. Ctrl-C and
 * Ctrl-D cancel, as in `promptHidden`, and so does the signal. Without a terminal the returned promise rejects.
 */
export function promptLine(
    question: string,
    input: PromptInput,
    output: PromptOutput,
    signal?: AbortSignal
): Promise<string> {
    if (input.isTTY !== true || input.setRawMode === undefined) {
        return Promise.reject(new HopwireError('There is no terminal to ask on.'))
    }
    if (signal?.aborted) {
        return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('The question was stopped'))
    }
    const setRawMode = input.setRawMode.bind(input)

    return new Promise<string>((resolve, reject) => {
        // Characters, not UTF-16 units: Backspace takes back what was typed as one
        const answer: string[] = []

        const finish = (settle: () => void): void => {
            input.off('data', onData)
            signal?.removeEventListener('abort', onAbort)
            setRawMode(false)
            input.pause()
            output.write('\n')
            settle()
        }

        const onAbort = (): void => {
            finish(() =>
                reject(signal?.reason instanceof Error ? signal.reason : new Error('The question was stopped'))
            )
        }

        const onData = (chunk: string): void => {
            for (const character of chunk) {
                if (character === '\r' || character === '\n') {
                    finish(() => resolve(answer.join('')))
                    return
                }
                if (character === CTRL_C || character === CTRL_D) {
                    finish(() => reject(new HopwireError('Cancelled; nothing was written.')))
                    return
                }
                if (character === ESCAPE) {
                    // An arrow or function key: the rest of the chunk is its sequence
                    return
                }
                if (BACKSPACE.has(character)) {
                    if (answer.pop() !== undefined) {
                        output.write('\b \b')
                    }
                } else if (character >= ' ') {
                    answer.push(character)
                    output.write(character)
                }
            }
        }

        input.setEncoding('utf8')
        // Raw mode, as for promptHidden: Ctrl-C and Ctrl-D arrive as characters, so a cancelled question ends the
        // same way on every terminal; the answer is echoed here
        setRawMode(true)
        output.write(question)
        input.resume()
        input.on('data', onData)
        signal?.addEventListener('abort', onAbort, { once: true })
    })
}
