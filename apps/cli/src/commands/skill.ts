import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HopwireError, errorCode } from '../errors.js'
import { printable } from '../output.js'
import { SKILL_TEXT } from '../skill-text.js'

/**
 * hopwire skill: the agent skill (skill-text.ts) printed, or written where coding agents read it. Only on this
 * explicit command, with every path printed, and taken out again by hopwire skill remove. Nothing is downloaded:
 * the text comes from the installed package.
 */

/** The skill folder of an agent that reads skills from <base>/<SKILL_DIR>/SKILL.md (Claude Code). */
export const SKILL_DIR = path.join('.claude', 'skills', 'hopwire')

/** The marks around the block hopwire skill writes into AGENTS.md; only what lies between them is ever changed. */
const BLOCK_BEGIN = '<!-- hopwire skill: begin (hopwire skill remove --agents-md takes it out) -->'
const BLOCK_END = '<!-- hopwire skill: end -->'

/** The first lines of a skill file Hopwire wrote, of whatever version. */
const OURS = /^---\r?\nname: hopwire\r?\n/

export type SkillTarget = 'user' | 'project' | 'agents-md'

export interface SkillOptions {
    action: 'print' | 'install' | 'remove'
    /** Where to write or remove; ignored by print */
    targets: SkillTarget[]
    /** Replace a skill file that is not Hopwire's */
    force: boolean
    /** The home directory (the user skill) and the working directory (the project skill, AGENTS.md) */
    home: string
    cwd: string
    print: (line: string) => void
}

/** The targets the flags name: the user's skill folder unless --project or --agents-md names others. */
export function skillTargets(project: boolean, agentsMd: boolean): SkillTarget[] {
    const targets: SkillTarget[] = []
    if (project) {
        targets.push('project')
    }
    if (agentsMd) {
        targets.push('agents-md')
    }
    return targets.length > 0 ? targets : ['user']
}

/** The skill file of a target that is a skill folder. */
export function skillFile(target: 'user' | 'project', home: string, cwd: string): string {
    return path.join(target === 'user' ? home : cwd, SKILL_DIR, 'SKILL.md')
}

/** The skill for AGENTS.md: without its front matter, every heading one level down, between the marks. */
export function agentsBlock(): string {
    const body = SKILL_TEXT.replace(/^---\n[\s\S]*?\n---\n\n/, '')
        .replace(/^(#+) /gm, '#$1 ')
        .trimEnd()
    return `${BLOCK_BEGIN}\n${body}\n${BLOCK_END}\n`
}

async function readText(file: string): Promise<string | null> {
    try {
        return await readFile(file, 'utf8')
    } catch (error) {
        if (errorCode(error) === 'ENOENT') {
            return null
        }
        throw new HopwireError(`${printable(file)} cannot be read (${errorCode(error) ?? 'unknown error'})`)
    }
}

async function write(file: string, text: string): Promise<void> {
    try {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, text, 'utf8')
    } catch (error) {
        throw new HopwireError(`${printable(file)} cannot be written (${errorCode(error) ?? 'unknown error'})`)
    }
}

/** What an installed skill file is: this version's, another version of Hopwire's, or not Hopwire's. */
export type SkillState = 'current' | 'other-version' | 'foreign' | 'absent'

export async function skillState(file: string): Promise<SkillState> {
    const text = await readText(file)
    if (text === null) {
        return 'absent'
    }
    if (text === SKILL_TEXT) {
        return 'current'
    }
    return OURS.test(text) ? 'other-version' : 'foreign'
}

/** Whether AGENTS.md holds the block: this version's, another, or none. */
export async function agentsState(file: string): Promise<SkillState> {
    const text = await readText(file)
    if (text === null || !text.includes(BLOCK_BEGIN)) {
        return 'absent'
    }
    return text.includes(agentsBlock()) ? 'current' : 'other-version'
}

export async function skill(options: SkillOptions): Promise<void> {
    if (options.action === 'print') {
        options.print(SKILL_TEXT.trimEnd())
        return
    }
    for (const target of options.targets) {
        if (target === 'agents-md') {
            await (options.action === 'install' ? installAgentsMd : removeAgentsMd)(options)
        } else {
            await (options.action === 'install' ? installSkill : removeSkill)(target, options)
        }
    }
}

async function installSkill(target: 'user' | 'project', options: SkillOptions): Promise<void> {
    const file = skillFile(target, options.home, options.cwd)
    const shown = printable(file)
    const state = await skillState(file)
    if (state === 'current') {
        options.print(`Skill        ${shown} is this version's already`)
        return
    }
    if (state === 'foreign' && !options.force) {
        throw new HopwireError(
            `${shown} is a skill that Hopwire did not write; move it away, or run hopwire skill install --force to replace it.`
        )
    }
    await write(file, SKILL_TEXT)
    options.print(`Skill        ${state === 'absent' ? 'wrote' : 'replaced'} ${shown}`)
}

async function removeSkill(target: 'user' | 'project', options: SkillOptions): Promise<void> {
    const file = skillFile(target, options.home, options.cwd)
    const shown = printable(file)
    const state = await skillState(file)
    if (state === 'absent') {
        options.print(`Skill        ${shown} is not there; nothing to remove`)
        return
    }
    if (state === 'foreign') {
        throw new HopwireError(`${shown} is a skill that Hopwire did not write; it stays where it is.`)
    }
    await rm(file)
    // The folder of the skill, when nothing else is in it
    await rmdir(path.dirname(file)).catch(() => {})
    options.print(`Skill        removed ${shown}`)
}

async function installAgentsMd(options: SkillOptions): Promise<void> {
    const file = path.join(options.cwd, 'AGENTS.md')
    const shown = printable(file)
    const text = (await readText(file)) ?? ''
    const block = agentsBlock()
    if (text.includes(block)) {
        options.print(`Skill        ${shown} holds this version's block already`)
        return
    }
    const replaced = replaceBlock(text, block)
    const next =
        replaced ?? `${text}${text === '' || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n'}${block}`
    await write(file, next)
    options.print(
        `Skill        ${text === '' ? 'wrote' : replaced === null ? 'added the block to' : 'replaced the block in'} ${shown}`
    )
}

async function removeAgentsMd(options: SkillOptions): Promise<void> {
    const file = path.join(options.cwd, 'AGENTS.md')
    const shown = printable(file)
    const text = await readText(file)
    const without = text === null ? null : replaceBlock(text, '')
    if (text === null || without === null) {
        options.print(`Skill        ${shown} holds no block of Hopwire; nothing to remove`)
        return
    }
    const rest = without.replace(/\n{3,}/g, '\n\n')
    if (rest.trim() === '') {
        await rm(file)
        options.print(`Skill        removed ${shown}, which held only the block`)
        return
    }
    await write(file, rest)
    options.print(`Skill        removed the block from ${shown}`)
}

/** The text with the block between the marks replaced; null when it has no complete block. */
function replaceBlock(text: string, block: string): string | null {
    const begin = text.indexOf(BLOCK_BEGIN)
    const end = text.indexOf(BLOCK_END, begin)
    if (begin === -1 || end === -1) {
        return null
    }
    const after = text.slice(end + BLOCK_END.length).replace(/^\r?\n/, '')
    return `${text.slice(0, begin)}${block}${after}`
}

/**
 * One line for hopwire doctor: where the skill is installed and whether it is this version's, or that it is not.
 * Only files are read.
 */
export async function skillReport(home: string, cwd: string): Promise<string> {
    const found: string[] = []
    const describe = (state: SkillState, update: string): string =>
        state === 'current'
            ? 'this version'
            : state === 'other-version'
              ? `another version; ${update} updates it`
              : 'not written by Hopwire'
    for (const target of ['user', 'project'] as const) {
        const file = skillFile(target, home, cwd)
        const state = await skillState(file).catch((): SkillState => 'absent')
        if (state !== 'absent') {
            const update = target === 'user' ? 'hopwire skill install' : 'hopwire skill install --project'
            found.push(`${printable(file)} (${describe(state, update)})`)
        }
    }
    const agents = path.join(cwd, 'AGENTS.md')
    const state = await agentsState(agents).catch((): SkillState => 'absent')
    if (state !== 'absent') {
        found.push(`${printable(agents)} (${describe(state, 'hopwire skill install --agents-md')})`)
    }
    return found.length > 0
        ? found.join(', ')
        : 'not installed; hopwire skill install tells your coding agent when to use Hopwire'
}
