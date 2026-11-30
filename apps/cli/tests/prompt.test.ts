import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { HopwireError } from '../src/errors.js'
import { promptHidden, promptLine, type PromptInput } from '../src/prompt.js'

/** A terminal as the prompt sees it: what is typed arrives as `data`, raw mode is remembered. */
class FakeTerminal extends EventEmitter implements PromptInput {
    isTTY = true
    raw = false
    paused = true
    /** Every change of the raw mode, in order */
    readonly modes: boolean[] = []
    /** What happened on the terminal, in order: raw mode changes and what was written to it */
    readonly events: string[] = []

    setRawMode(mode: boolean): void {
        this.raw = mode
        this.modes.push(mode)
        this.events.push(`raw ${mode}`)
    }

    setEncoding(): void {}

    resume(): void {
        this.paused = false
    }

    pause(): void {
        this.paused = true
    }

    type(text: string): void {
        this.emit('data', text)
    }
}

function terminal(): { input: FakeTerminal; written: string[]; output: { write(text: string): void } } {
    const written: string[] = []
    const input = new FakeTerminal()
    return {
        input,
        written,
        output: {
            write: (text) => {
                written.push(text)
                input.events.push(`write ${JSON.stringify(text)}`)
            },
        },
    }
}

describe('hidden prompt', () => {
    it('asks the question and reads the answer without echoing it', async () => {
        const { input, written, output } = terminal()

        const answer = promptHidden('API token: ', input, output)
        expect(input.raw).toBe(true)
        expect(input.paused).toBe(false)
        input.type('hw_')
        input.type('secret')
        input.type('\r')

        expect(await answer).toBe('hw_secret')
        // Only the question and the line end after the answer were written
        expect(written).toEqual(['API token: ', '\n'])
        expect(input.modes).toEqual([true, false])
        expect(input.paused).toBe(true)
        expect(input.listenerCount('data')).toBe(0)
    })

    it('stops echoing before it shows the question, so an answer pasted at once is not shown either', async () => {
        const { input, output } = terminal()

        const answer = promptHidden('API token: ', input, output)
        input.type('x\n')
        await answer

        // A terminal that still echoes when the question appears would show what is typed that instant
        expect(input.events).toEqual(['raw true', 'write "API token: "', 'raw false', 'write "\\n"'])
    })

    it('is stopped from outside with the reason given, and gives the terminal back', async () => {
        const { input, written, output } = terminal()
        const controller = new AbortController()
        const reason = new Error('the process was told to stop')

        const answer = promptHidden('API token: ', input, output, controller.signal)
        input.type('hw_half')
        controller.abort(reason)

        await expect(answer).rejects.toBe(reason)
        expect(input.raw).toBe(false)
        expect(input.paused).toBe(true)
        expect(input.listenerCount('data')).toBe(0)
        expect(written.join('')).not.toContain('hw_half')
    })

    it('does not ask at all when it was stopped before', async () => {
        const { input, written, output } = terminal()
        const controller = new AbortController()
        controller.abort()

        await expect(promptHidden('API token: ', input, output, controller.signal)).rejects.toBe(
            controller.signal.reason
        )
        expect(written).toEqual([])
        expect(input.modes).toEqual([])
    })

    it('takes a pasted answer with its line end, and nothing after it', async () => {
        const { input, output } = terminal()

        const answer = promptHidden('API token: ', input, output)
        input.type('hw_pasted\nrm -rf\n')

        expect(await answer).toBe('hw_pasted')
    })

    it('lets the user correct the answer with backspace and ignores other control characters', async () => {
        const { input, output } = terminal()

        const answer = promptHidden('API token: ', input, output)
        input.type('abx\u007fc\b\u001b\t')
        input.type('d\n')

        expect(await answer).toBe('abd')
    })

    it.each([
        ['Ctrl-C', '\u0003'],
        ['Ctrl-D', '\u0004'],
    ])('is cancelled by %s and gives the terminal back', async (_label, key) => {
        const { input, written, output } = terminal()

        const answer = promptHidden('API token: ', input, output)
        input.type(`hw_half${key}`)

        await expect(answer).rejects.toBeInstanceOf(HopwireError)
        await expect(answer).rejects.toThrow('Cancelled; nothing was stored.')
        expect(input.raw).toBe(false)
        expect(input.paused).toBe(true)
        expect(written.join('')).not.toContain('hw_half')
    })

    it('does not ask when the input is not a terminal', async () => {
        const { input, written, output } = terminal()
        input.isTTY = false

        await expect(promptHidden('API token: ', input, output)).rejects.toBeInstanceOf(HopwireError)
        expect(written).toEqual([])
        expect(input.modes).toEqual([])
    })
})

describe('line prompt', () => {
    it('shows the answer as it is typed and gives the terminal back after Enter', async () => {
        const { input, written, output } = terminal()

        const answer = promptLine('Name of the service [web] ', input, output)
        expect(input.raw).toBe(true)
        input.type('ap')
        input.type('i\r')

        expect(await answer).toBe('api')
        expect(written).toEqual(['Name of the service [web] ', 'a', 'p', 'i', '\n'])
        expect(input.modes).toEqual([true, false])
        expect(input.paused).toBe(true)
        expect(input.listenerCount('data')).toBe(0)
    })

    it('takes back a character with backspace, also on the screen, and ignores arrow keys', async () => {
        const { input, written, output } = terminal()

        const answer = promptLine('Port ', input, output)
        input.type('\u007f')
        input.type('305\b')
        input.type('\u001b[D')
        input.type('00\n')

        expect(await answer).toBe('3000')
        expect(written.join('')).toBe('Port 305\b \b00\n')
    })

    it.each([
        ['Ctrl-C', '\u0003'],
        ['Ctrl-D', '\u0004'],
    ])('is cancelled by %s and gives the terminal back', async (_label, key) => {
        const { input, output } = terminal()

        const answer = promptLine('Port ', input, output)
        input.type(`30${key}`)

        await expect(answer).rejects.toThrow('Cancelled; nothing was written.')
        expect(input.raw).toBe(false)
        expect(input.paused).toBe(true)
    })

    it('is stopped from outside with the reason given', async () => {
        const { input, output } = terminal()
        const controller = new AbortController()
        const reason = new Error('the process was told to stop')

        const answer = promptLine('Port ', input, output, controller.signal)
        controller.abort(reason)

        await expect(answer).rejects.toBe(reason)
        expect(input.raw).toBe(false)
        expect(input.listenerCount('data')).toBe(0)
    })

    it('does not ask when the input is not a terminal', async () => {
        const { input, written, output } = terminal()
        input.isTTY = false

        await expect(promptLine('Port ', input, output)).rejects.toBeInstanceOf(HopwireError)
        expect(written).toEqual([])
    })
})
