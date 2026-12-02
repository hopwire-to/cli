import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config.js'
import {
    changedSettings,
    configWithSettings,
    createConfigFile,
    editConfigText,
    saveToConfigFile,
    setBoolean,
    settingsOfConfig,
    unavailable,
    withSetting,
    type TunnelSettings,
} from '../src/settings.js'

const EXAMPLE = path.resolve(import.meta.dirname, '../../../hopwire.example.yaml')

const base: TunnelSettings = {
    share: false,
    team: false,
    relay: false,
    websocket: true,
    agent: true,
    services: [{ name: 'api', public: false }],
}

/** The lines that differ between two texts, as [removed, added]. */
function changedLines(before: string, after: string): { removed: string[]; added: string[] } {
    const a = before.split('\n')
    const b = after.split('\n')
    return { removed: a.filter((line) => !b.includes(line)), added: b.filter((line) => !a.includes(line)) }
}

describe('the settings of a tunnel', () => {
    it('lets what depends on a setting follow it', () => {
        const shared = withSetting(base, 'share', true)
        expect(shared).toMatchObject({ share: true, team: false, relay: false })
        // The relay is for the team only
        const relayed = withSetting(shared, 'relay', true)
        expect(relayed).toMatchObject({ share: true, team: true, relay: true })
        expect(withSetting(relayed, 'team', false)).toMatchObject({ share: true, team: false, relay: false })
        expect(withSetting(relayed, 'share', false)).toMatchObject({ share: false, team: false, relay: false })
        expect(withSetting(base, 'public:api', true).services).toEqual([{ name: 'api', public: true }])
        // The settings handed in are never changed
        expect(base.services[0]?.public).toBe(false)
    })

    it('says why a setting cannot be turned on, and what differs between two states', () => {
        expect(unavailable(base, 'team')).toBe('needs sharing')
        expect(unavailable(base, 'relay')).toBe('needs sharing')
        expect(unavailable(withSetting(base, 'share', true), 'team')).toBeNull()
        expect(unavailable(base, 'public:api')).toBeNull()
        expect(changedSettings(base, withSetting(withSetting(base, 'agent', false), 'public:api', true))).toEqual([
            'public:api',
            'agent',
        ])
    })

    it('reads the settings of a hopwire.yaml and puts changed ones in its place', async () => {
        const config = parseConfig(await readFile(EXAMPLE, 'utf8'))
        const settings = settingsOfConfig(config, undefined)

        expect(settings).toMatchObject({ share: false, websocket: true, agent: true })
        expect(settings.services.map((service) => [service.name, service.public])).toEqual([
            ['web', false],
            ['api', true],
            ['hooks', true],
        ])
        expect(settingsOfConfig(config, false).agent).toBe(false)

        const changed = configWithSettings(
            config,
            withSetting(withSetting(settings, 'share', true), 'public:api', false)
        )
        expect(changed.share).toBe(true)
        expect(changed.services.find((service) => service.name === 'api')?.public).toBe(false)
        expect(changed.services.find((service) => service.name === 'hooks')?.public).toBe(true)
    })
})

describe('saving settings to hopwire.yaml', () => {
    let example: string
    let inFile: TunnelSettings

    beforeEach(async () => {
        example = await readFile(EXAMPLE, 'utf8')
        inFile = settingsOfConfig(parseConfig(example), undefined)
    })

    it('changes the one word of a key the file has, and nothing else', () => {
        const edited = editConfigText(example, inFile, withSetting(inFile, 'share', true), 'hopwire.yaml')

        expect(changedLines(example, edited)).toEqual({ removed: ['    share: false'], added: ['    share: true'] })
        expect(edited.split('\n')).toHaveLength(example.split('\n').length)
        expect(parseConfig(edited).share).toBe(true)
    })

    it('adds one line for a key the file leaves out, at the indent of its section', () => {
        const shared = withSetting(inFile, 'share', true)
        const withTeam = editConfigText(example, inFile, withSetting(shared, 'team', true), 'hopwire.yaml')

        expect(changedLines(example, withTeam)).toEqual({
            removed: ['    share: false'],
            added: ['    share: true', '    team: true'],
        })
        expect(parseConfig(withTeam)).toMatchObject({ share: true, team: true })

        const webPublic = editConfigText(example, inFile, withSetting(inFile, 'public:web', true), 'hopwire.yaml')
        // One line more, and every line of the file is still there in its order
        expect(webPublic.split('\n')).toHaveLength(example.split('\n').length + 1)
        expect(
            webPublic
                .split('\n')
                .filter((line) => line !== '        public: true')
                .join('\n')
        ).toBe(
            example
                .split('\n')
                .filter((line) => line !== '        public: true')
                .join('\n')
        )
        expect(parseConfig(webPublic).services.find((service) => service.name === 'web')?.public).toBe(true)
    })

    it('adds a section the file only has as a comment', () => {
        const edited = editConfigText(
            example,
            inFile,
            withSetting(withSetting(inFile, 'websocket', false), 'agent', false),
            'hopwire.yaml'
        )

        expect(changedLines(example, edited).removed).toEqual([])
        expect(changedLines(example, edited).added).toEqual(['capture:', '    websocket: false', 'agent: false'])
        expect(parseConfig(edited)).toMatchObject({ captureWebSocket: false, agent: false })
        // Everything the user wrote is still there, comments included
        expect(edited.startsWith(example.trimEnd())).toBe(true)
    })

    it('fills a section that is a name with nothing under it, in the indent of the file', () => {
        const text = 'version: 1\np2p:\n  # share: true\nservices:\n  api:\n    local: http://127.0.0.1:3000\n'

        expect(setBoolean(text, ['p2p', 'share'], true, 'hopwire.yaml')).toBe(
            'version: 1\np2p:\n  share: true\n  # share: true\nservices:\n  api:\n    local: http://127.0.0.1:3000\n'
        )
        expect(setBoolean('version: 1\nagent:\n', ['agent'], false, 'hopwire.yaml')).toBe('version: 1\nagent: false\n')
        // A file without a last newline gets one before the new line
        expect(setBoolean('version: 1', ['agent'], false, 'hopwire.yaml')).toBe('version: 1\nagent: false\n')
    })

    it('refuses a key that is something else than true or false', () => {
        expect(() => setBoolean('version: 1\np2p: [a]\n', ['p2p', 'share'], true, 'hopwire.yaml')).toThrow(
            'p2p.share in hopwire.yaml cannot be changed from here; change it in the file.'
        )
    })

    it('writes nothing for a key the file holds already, changed there since the tunnel started', () => {
        const onDisk = example.replace('    share: false', '    share: true')
        const wanted = withSetting(withSetting(inFile, 'share', true), 'team', true)

        expect(editConfigText(onDisk, inFile, withSetting(inFile, 'share', true), 'hopwire.yaml')).toBe(onDisk)
        // Only team is still to write
        expect(changedLines(onDisk, editConfigText(onDisk, inFile, wanted, 'hopwire.yaml')).added).toEqual([
            '    team: true',
        ])
    })

    it('refuses a file that is no longer valid YAML', () => {
        expect(() =>
            editConfigText('version: [1\n', inFile, withSetting(inFile, 'share', true), 'hopwire.yaml')
        ).toThrow('hopwire.yaml is no longer valid YAML; correct the file, then save again.')
    })
})

describe('the files of a save', () => {
    let dir: string

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-settings-'))
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('edits an existing file in place', async () => {
        const file = path.join(dir, 'hopwire.yaml')
        const text = await readFile(EXAMPLE, 'utf8')
        await writeFile(file, text)
        const inFile = settingsOfConfig(parseConfig(text), undefined)

        await saveToConfigFile(file, 'hopwire.yaml', inFile, withSetting(inFile, 'share', true))

        expect(parseConfig(await readFile(file, 'utf8')).share).toBe(true)
        await expect(
            saveToConfigFile(path.join(dir, 'gone.yaml'), 'gone.yaml', inFile, withSetting(inFile, 'share', true))
        ).rejects.toThrow('gone.yaml cannot be read (ENOENT); nothing was saved.')
    })

    it('creates a file for hopwire http that hopwire up accepts, with the settings of the run', async () => {
        const file = path.join(dir, 'hopwire.yaml')
        const target = {
            file,
            shown: 'hopwire.yaml',
            serviceName: 'default',
            local: new URL('http://127.0.0.1:3000'),
            subdomain: null,
            urls: null,
        }
        const settings = withSetting(
            withSetting({ ...base, services: [{ name: 'default', public: false }] }, 'share', true),
            'agent',
            false
        )

        await createConfigFile(target, settings)

        const config = parseConfig(await readFile(file, 'utf8'))
        expect(config).toMatchObject({ share: true, team: false, agent: false, captureWebSocket: true })
        expect(config.services).toHaveLength(1)
        expect(config.services[0]).toMatchObject({ name: 'default', public: false })
        expect(config.services[0]?.local.origin).toBe('http://127.0.0.1:3000')

        // Never replaces a file
        await expect(createConfigFile(target, settings)).rejects.toThrow('hopwire.yaml exists already')
    })

    it('needs the edge of an account for a file with a public service', async () => {
        const target = {
            file: path.join(dir, 'hopwire.yaml'),
            shown: 'hopwire.yaml',
            serviceName: 'default',
            local: new URL('http://127.0.0.1:3000'),
            subdomain: 'ada',
            urls: null,
        }
        const settings: TunnelSettings = { ...base, services: [{ name: 'default', public: true }] }

        await expect(createConfigFile(target, settings)).rejects.toThrow('run hopwire login first')
        await createConfigFile(
            {
                ...target,
                urls: { edgeUrl: new URL('wss://edge.hwr.test'), controlPlaneUrl: new URL('https://hopwire.test') },
            },
            settings
        )
        const config = parseConfig(await readFile(target.file, 'utf8'))
        expect(config.services[0]).toMatchObject({ public: true, subdomain: 'ada' })
        expect(config.edgeUrl?.origin).toBe('wss://edge.hwr.test')
    })
})
