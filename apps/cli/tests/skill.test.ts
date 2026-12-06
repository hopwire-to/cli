import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { run } from '../src/cli.js'
import { agentsBlock, skillReport } from '../src/commands/skill.js'
import { HopwireError, UsageError } from '../src/errors.js'
import { COMMANDS } from '../src/help.js'
import { TOOLS } from '../src/mcp/tools.js'
import { SKILL_TEXT } from '../src/skill-text.js'

let home = ''
let project = ''

beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'hopwire-skill-home-'))
    project = await mkdtemp(path.join(os.tmpdir(), 'hopwire-skill-project-'))
})

afterEach(async () => {
    await rm(home, { recursive: true, force: true })
    await rm(project, { recursive: true, force: true })
})

async function skill(...argv: string[]): Promise<string[]> {
    const lines: string[] = []
    await run(['skill', ...argv], {
        print: (line) => lines.push(line),
        env: { HOME: home, HOPWIRE_HOME: path.join(home, '.hopwire') },
        cwd: project,
    })
    return lines
}

const userSkill = (): string => path.join(home, '.claude', 'skills', 'hopwire', 'SKILL.md')
const projectSkill = (): string => path.join(project, '.claude', 'skills', 'hopwire', 'SKILL.md')
const agentsFile = (): string => path.join(project, 'AGENTS.md')

describe('the skill text', () => {
    it('names only commands, flags, tools and arguments this version has', async () => {
        const reference: string[] = []
        await run(['help', '--all'], { print: (line) => reference.push(line), env: {} })
        const fullReference = reference.join('\n')

        for (const [, name] of SKILL_TEXT.matchAll(/`hopwire ([a-z]+)/g)) {
            expect(COMMANDS[name ?? ''], `hopwire ${name}`).toBeDefined()
        }
        for (const [flag] of SKILL_TEXT.matchAll(/--[a-z][a-z-]+/g)) {
            expect(fullReference, flag).toContain(flag)
        }
        const tools = new Map(TOOLS.map((tool) => [tool.name, tool]))
        const named = [...SKILL_TEXT.matchAll(/hopwire_[a-z_]+/g)].map(([name]) => name)
        expect(named.length).toBeGreaterThan(5)
        for (const name of named) {
            expect(tools.has(name), name).toBe(true)
        }
        const argumentsOfTools = new Set(
            TOOLS.flatMap((tool) => Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>))
        )
        for (const argument of [
            'status',
            'pathContains',
            'method',
            'service',
            'id',
            'exchangeId',
            'provider',
            'path',
            'event',
            'body',
        ]) {
            expect(SKILL_TEXT).toContain(`\`${argument}`)
            expect(argumentsOfTools.has(argument), argument).toBe(true)
        }
    })

    it('is a skill file with a name and a description, and has no em dash', () => {
        expect(SKILL_TEXT).toMatch(/^---\nname: hopwire\ndescription: [^\n]{80,1024}\n---\n\n# Hopwire\n/)
        expect(SKILL_TEXT).not.toContain('—')
    })

    it('is the same text as the copy the website serves', () => {
        // docs/user/skill.md in the monorepo, docs/skill.md in the public repository of the CLI
        const copies = ['../../../docs/user/skill.md', '../../../docs/skill.md']
            .map((relative) => new URL(relative, import.meta.url))
            .filter((url) => existsSync(url))
        expect(copies.length).toBeGreaterThan(0)
        for (const copy of copies) {
            expect(
                readFileSync(copy, 'utf8'),
                "Write it again with: npx tsx -e \"import('./apps/cli/src/skill-text.ts').then(m=>require('fs').writeFileSync('docs/user/skill.md', m.SKILL_TEXT))\""
            ).toBe(SKILL_TEXT)
        }
    })
})

describe('hopwire skill', () => {
    it('prints the skill', async () => {
        expect((await skill()).join('\n')).toBe(SKILL_TEXT.trimEnd())
    })

    it('installs it for every project, says when it is current, and updates another version', async () => {
        expect(await skill('install')).toEqual([`Skill        wrote ${userSkill()}`])
        expect(await readFile(userSkill(), 'utf8')).toBe(SKILL_TEXT)
        expect(await skill('install')).toEqual([`Skill        ${userSkill()} is this version's already`])

        await writeFile(userSkill(), '---\nname: hopwire\ndescription: an older one\n---\n')
        expect(await skill('install')).toEqual([`Skill        replaced ${userSkill()}`])
        expect(await readFile(userSkill(), 'utf8')).toBe(SKILL_TEXT)
    })

    it('leaves a skill it did not write unless told to replace it', async () => {
        await mkdir(path.dirname(userSkill()), { recursive: true })
        await writeFile(userSkill(), '---\nname: my-own\n---\n')

        await expect(skill('install')).rejects.toBeInstanceOf(HopwireError)
        await expect(skill('install')).rejects.toThrow('is a skill that Hopwire did not write')
        expect(await readFile(userSkill(), 'utf8')).toBe('---\nname: my-own\n---\n')
        await expect(skill('remove')).rejects.toThrow('it stays where it is')

        expect(await skill('install', '--force')).toEqual([`Skill        replaced ${userSkill()}`])
    })

    it('installs into the project with --project and removes what it wrote', async () => {
        expect(await skill('install', '--project')).toEqual([`Skill        wrote ${projectSkill()}`])
        expect(await readFile(projectSkill(), 'utf8')).toBe(SKILL_TEXT)
        expect(existsSync(userSkill())).toBe(false)

        expect(await skill('remove', '--project')).toEqual([`Skill        removed ${projectSkill()}`])
        expect(existsSync(path.dirname(projectSkill()))).toBe(false)
        expect(await skill('remove', '--project')).toEqual([
            `Skill        ${projectSkill()} is not there; nothing to remove`,
        ])
    })

    it('keeps a block in AGENTS.md and touches nothing else of the file', async () => {
        await writeFile(agentsFile(), '# Project\n\nRun the tests with npm test.\n')

        expect(await skill('install', '--agents-md')).toEqual([`Skill        added the block to ${agentsFile()}`])
        const installed = await readFile(agentsFile(), 'utf8')
        expect(installed).toBe(`# Project\n\nRun the tests with npm test.\n\n${agentsBlock()}`)
        expect(agentsBlock()).toContain('## Hopwire\n')
        expect(agentsBlock()).not.toContain('name: hopwire')
        expect(await skill('install', '--agents-md')).toEqual([
            `Skill        ${agentsFile()} holds this version's block already`,
        ])

        // An older block is replaced where it stands, and what follows it stays
        const older = installed.replace(
            /## Hopwire[\s\S]*<!-- hopwire skill: end -->/,
            '## Hopwire\nold\n<!-- hopwire skill: end -->'
        )
        await writeFile(agentsFile(), `${older}\n## Later\n`)
        expect(await skill('install', '--agents-md')).toEqual([`Skill        replaced the block in ${agentsFile()}`])
        expect(await readFile(agentsFile(), 'utf8')).toBe(`${installed}\n## Later\n`)

        expect(await skill('remove', '--agents-md')).toEqual([`Skill        removed the block from ${agentsFile()}`])
        expect(await readFile(agentsFile(), 'utf8')).toBe('# Project\n\nRun the tests with npm test.\n\n## Later\n')
    })

    it('writes AGENTS.md when there is none, and removes the file when it held only the block', async () => {
        expect(await skill('install', '--agents-md', '--project')).toEqual([
            `Skill        wrote ${projectSkill()}`,
            `Skill        wrote ${agentsFile()}`,
        ])
        expect(await skill('remove', '--agents-md')).toEqual([
            `Skill        removed ${agentsFile()}, which held only the block`,
        ])
        expect(await readdir(project)).toEqual(['.claude'])
    })

    it.each([
        [['update'], 'hopwire skill takes install or remove'],
        [['--project'], '--project, --agents-md and --force go with hopwire skill install'],
        [['remove', '--force'], '--force goes with hopwire skill install'],
        [['install', 'more'], 'Too many arguments; the command is hopwire skill [install | remove]'],
    ])('refuses %j', async (argv, message) => {
        const running = skill(...argv)
        await expect(running).rejects.toBeInstanceOf(UsageError)
        await expect(running).rejects.toThrow(message)
        expect(existsSync(userSkill())).toBe(false)
    })
})

describe('the skill in hopwire doctor', () => {
    it('says where it is and whether it is this version', async () => {
        expect(await skillReport(home, project)).toBe(
            'not installed; hopwire skill install tells your coding agent when to use Hopwire'
        )
        await skill('install')
        await skill('install', '--agents-md')
        await writeFile(agentsFile(), (await readFile(agentsFile(), 'utf8')).replace('## Hopwire', '## Hopwire, older'))

        expect(await skillReport(home, project)).toBe(
            `${userSkill()} (this version), ${agentsFile()} (another version; hopwire skill install --agents-md updates it)`
        )
    })
})
