import { describe, expect, it } from 'vitest'
import { run } from '../src/cli.js'
import { COMMANDS, commandHelp, overview } from '../src/help.js'

const printed = async (argv: string[]): Promise<string> => {
    const lines: string[] = []
    await run(argv, { print: (line) => lines.push(line), env: { HOPWIRE_HOME: '/nonexistent/hopwire-help-test' } })
    return lines.join('\n')
}

describe('the help', () => {
    it('fits every command on one screen of 80 columns', () => {
        const lines = overview().split('\n')

        expect(lines.length).toBeLessThanOrEqual(24)
        expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(80)
        for (const name of Object.keys(COMMANDS)) {
            expect(overview()).toMatch(new RegExp(`(^  |, )${name}\\b`, 'm'))
        }
    })

    it('keeps a gap between every command and its summary', () => {
        for (const [name, command] of Object.entries(COMMANDS)) {
            const head = `${name} ${command.args}`.trimEnd()
            const line = overview()
                .split('\n')
                .find((candidate) => candidate.startsWith(`  ${head}`) && candidate.endsWith(command.summary))

            if (line !== undefined) {
                expect(line.slice(2 + head.length, -command.summary.length)).toMatch(/^ {2,}$/)
            }
        }
        expect(overview()).toContain('fix [<exchange-id>]  Replay a failed request until it passes')
    })

    it('is the overview for hopwire, hopwire --help and hopwire help', async () => {
        expect(await printed([])).toBe(overview())
        expect(await printed(['--help'])).toBe(overview())
        expect(await printed(['help'])).toBe(overview())
        expect(await printed(['help', 'bogus'])).toBe(overview())
    })

    it.each(Object.keys(COMMANDS))('shows only %s for its --help, on lines of at most 100 columns', async (name) => {
        const text = await printed([name, '--help'])

        expect(text).toBe(commandHelp(name))
        expect(text).toBe(await printed(['help', name]))
        expect(text.startsWith(`Usage: hopwire ${name}`)).toBe(true)
        expect(text).not.toContain('Options for ')
        expect(Math.max(...text.split('\n').map((line) => line.length))).toBeLessThanOrEqual(100)
        expect(text.split('\n').length).toBeLessThanOrEqual(40)
    })

    it('keeps the full reference under hopwire help --all, with every option of the short help in it', async () => {
        const all = await printed(['help', '--all'])

        expect(all).toBe(await printed(['--help', '--all']))
        expect(all).toContain('Options for http:')
        for (const command of Object.values(COMMANDS)) {
            for (const option of command.options) {
                expect(all).toContain(option.flag.split(' ')[0])
            }
        }
    })

    it('names in the short help every option a command takes', async () => {
        // An option the parser refuses is a usage error; every flag of the short help must pass it
        for (const [name, command] of Object.entries(COMMANDS)) {
            for (const option of command.options) {
                const [flag = '', value] = option.flag.split(' ')
                const argument = value === undefined ? flag : `${flag}=x`
                await expect(
                    printed([name, argument, '--help']).catch((error: unknown) => String(error))
                ).resolves.toBe(commandHelp(name))
            }
        }
    })

    it('refuses --all outside the help', async () => {
        await expect(printed(['http', '3000', '--all'])).rejects.toThrow('--all is not an option of hopwire http')
    })
})
