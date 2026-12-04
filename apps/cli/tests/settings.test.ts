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
    invalidAuth,
    invalidValue,
    removeKey,
    saveToConfigFile,
    setBoolean,
    setKey,
    settingKind,
    settingsOfConfig,
    unavailable,
    withSetting,
    yamlText,
    type TunnelSettings,
} from '../src/settings.js'

const EXAMPLE = path.resolve(import.meta.dirname, '../../../hopwire.example.yaml')
const KEY = 'a'.repeat(64)

const base: TunnelSettings = {
    share: false,
    team: false,
    relay: false,
    allow: [],
    websocket: true,
    agent: true,
    services: [
        { name: 'api', target: 'http://127.0.0.1:3000', public: false, subdomain: null, basicAuth: null, logs: [] },
    ],
}

/** The lines one text has and the other has not. */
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
        // The team is its own list
        const listed = withSetting(shared, 'allow', [KEY.toUpperCase()])
        expect(listed.allow).toEqual([KEY])
        expect(withSetting(listed, 'team', true).allow).toEqual([])
        // The settings handed in are never changed
        expect(base).toMatchObject({ share: false, allow: [] })
    })

    it('changes the settings of a service: name, public URL, subdomain, Basic Auth, log files', () => {
        expect(withSetting(base, '0:public', true).services[0]?.public).toBe(true)
        expect(withSetting(base, '0:name', 'backend').services[0]?.name).toBe('backend')
        expect(withSetting(base, '0:subdomain', 'ada').services[0]?.subdomain).toBe('ada')
        // An empty subdomain is none: the fixed URL of the organisation
        expect(
            withSetting(withSetting(base, '0:subdomain', 'ada'), '0:subdomain', '').services[0]?.subdomain
        ).toBeNull()
        expect(withSetting(base, '0:auth', 'ada:secret').services[0]?.basicAuth).toBe('ada:secret')
        expect(withSetting(withSetting(base, '0:auth', 'ada:secret'), '0:auth', null).services[0]?.basicAuth).toBeNull()
        const logs = withSetting(base, '0:logs', ['storage/logs/laravel.log', 'other/laravel.log']).services[0]?.logs
        expect(logs).toEqual([
            { path: 'storage/logs/laravel.log', name: 'laravel' },
            { path: 'other/laravel.log', name: 'laravel-2' },
        ])
        expect(base.services[0]).toMatchObject({ name: 'api', public: false, logs: [] })
        expect(settingKind('0:auth')).toBe('auth')
        expect(settingKind('0:logs')).toBe('list')
        expect(settingKind('0:name')).toBe('text')
        expect(settingKind('relay')).toBe('switch')
    })

    it('says why a setting cannot be changed, and what differs between two states', () => {
        expect(unavailable(base, 'team')).toBe('needs sharing')
        expect(unavailable(base, 'allow')).toBe('needs sharing')
        expect(unavailable(withSetting(base, 'share', true), 'team')).toBeNull()
        expect(unavailable(withSetting(withSetting(base, 'share', true), 'team', true), 'allow')).toBe(
            'with Team only the team is the list'
        )
        expect(unavailable(base, '0:subdomain')).toBe('needs the public URL')
        expect(unavailable(base, '0:auth')).toBe('needs the public URL')
        expect(unavailable(withSetting(base, '0:public', true), '0:auth')).toBeNull()
        expect(unavailable(base, '0:name')).toBeNull()
        expect(changedSettings(base, withSetting(withSetting(base, 'agent', false), '0:name', 'x'))).toEqual([
            '0:name',
            'agent',
        ])
    })

    it('checks what is typed', () => {
        const two: TunnelSettings = { ...base, services: [...base.services, { ...base.services[0]!, name: 'web' }] }
        expect(invalidValue(two, '0:name', 'web')).toBe('Another service has that name.')
        expect(invalidValue(two, '0:name', 'backend')).toBeNull()
        expect(invalidValue(two, '0:name', '')).toContain('A service name is')
        expect(invalidValue(base, '0:subdomain', 'Ada!')).toContain('3 to 63 lowercase letters')
        expect(invalidValue(base, '0:subdomain', 'ada-api')).toBeNull()
        expect(invalidValue(base, '0:subdomain', '')).toBeNull()
        expect(invalidValue(base, 'allow', 'nope')).toContain('64 hexadecimal characters')
        expect(invalidValue({ ...base, allow: [KEY] }, 'allow', KEY.toUpperCase())).toBe(
            'That key is on the list already.'
        )
        expect(invalidValue(base, '0:logs', ' ')).toBe('Give the path of a log file.')
        expect(invalidAuth('', 'x')).toContain('The user must not be empty')
        expect(invalidAuth('a:b', 'x')).toContain('no colon')
        expect(invalidAuth('ada', '')).toBe('The password must not be empty.')
        expect(invalidAuth('ada', 'a secret: with colon')).toBeNull()
    })

    it('reads the settings of a hopwire.yaml and puts changed ones in its place', async () => {
        const config = parseConfig(await readFile(EXAMPLE, 'utf8'))
        const settings = settingsOfConfig(config, undefined)

        expect(settings).toMatchObject({ share: false, websocket: true, agent: true, allow: [] })
        expect(settings.services.map((service) => [service.name, service.public, service.subdomain])).toEqual([
            ['web', false, null],
            ['api', true, 'demo-api'],
            ['hooks', true, null],
        ])
        expect(settings.services[1]).toMatchObject({ basicAuth: 'demo:change-me', target: 'http://127.0.0.1:8080' })
        expect(settingsOfConfig(config, false).agent).toBe(false)

        let wanted = withSetting(withSetting(settings, 'share', true), '1:public', false)
        wanted = withSetting(withSetting(wanted, '0:name', 'frontend'), 'allow', [KEY])
        wanted = withSetting(withSetting(wanted, '2:subdomain', 'hooks-x'), '2:auth', 'ada:secret')
        const changed = configWithSettings(config, wanted)
        expect(changed).toMatchObject({ share: true, allow: [KEY] })
        expect(changed.services.map((service) => [service.name, service.public])).toEqual([
            ['frontend', false],
            ['api', false],
            ['hooks', true],
        ])
        expect(changed.services[2]).toMatchObject({ subdomain: 'hooks-x', basicAuth: 'ada:secret' })
        // Without sharing the list of keys is not applied
        expect(configWithSettings(config, withSetting(wanted, 'share', false)).allow).toBeNull()
    })
})

describe('changing a hopwire.yaml as text', () => {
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

        const webPublic = editConfigText(example, inFile, withSetting(inFile, '0:public', true), 'hopwire.yaml')
        expect(webPublic.split('\n')).toHaveLength(example.split('\n').length + 1)
        expect(parseConfig(webPublic).services.find((service) => service.name === 'web')?.public).toBe(true)
    })

    it('adds a section the file only has as a comment, after everything the user wrote', () => {
        const wanted = withSetting(withSetting(inFile, 'websocket', false), 'agent', false)
        const edited = editConfigText(example, inFile, wanted, 'hopwire.yaml')

        expect(changedLines(example, edited)).toEqual({
            removed: [],
            added: ['capture:', '    websocket: false', 'agent: false'],
        })
        expect(edited.startsWith(example.trimEnd())).toBe(true)
        expect(parseConfig(edited)).toMatchObject({ captureWebSocket: false, agent: false })
    })

    it('changes and removes a subdomain', () => {
        const renamed = editConfigText(example, inFile, withSetting(inFile, '1:subdomain', 'ada-api'), 'hopwire.yaml')
        expect(changedLines(example, renamed)).toEqual({
            removed: ['        subdomain: demo-api'],
            added: ['        subdomain: ada-api'],
        })

        const removed = editConfigText(example, inFile, withSetting(inFile, '1:subdomain', ''), 'hopwire.yaml')
        expect(changedLines(example, removed)).toEqual({ removed: ['        subdomain: demo-api'], added: [] })
        expect(parseConfig(removed).services[1]?.subdomain).toBeNull()

        const added = editConfigText(example, inFile, withSetting(inFile, '2:subdomain', 'my-hooks'), 'hopwire.yaml')
        expect(parseConfig(added).services[2]?.subdomain).toBe('my-hooks')
    })

    it('sets Basic Auth as a reference to a variable, changes it and takes its section away with it', () => {
        const changed = editConfigText(
            example,
            inFile,
            withSetting(inFile, '1:auth', 'ada:a "quoted" #secret'),
            'hopwire.yaml'
        )
        // Only the one line changes, and the password is not in it
        expect(changedLines(example, changed)).toEqual({
            removed: ['            basic: demo:change-me'],
            added: ['            basic: "ada:${HOPWIRE_BASIC_AUTH_API}"'],
        })
        expect(changed).not.toContain('quoted')
        expect(
            parseConfig(changed, 'hopwire.yaml', { HOPWIRE_BASIC_AUTH_API: 'a "quoted" #secret' }).services[1]
                ?.basicAuth
        ).toBe('ada:a "quoted" #secret')
        expect(() => parseConfig(changed, 'hopwire.yaml', {})).toThrow(/HOPWIRE_BASIC_AUTH_API/)

        const off = editConfigText(example, inFile, withSetting(inFile, '1:auth', null), 'hopwire.yaml')
        expect(parseConfig(off).services[1]?.basicAuth).toBeNull()
        expect(off).not.toContain('auth:')
        expect(off).not.toContain('demo:change-me')
        expect(off).toContain('        subdomain: demo-api')

        const on = editConfigText(example, inFile, withSetting(inFile, '2:auth', 'ada:secret'), 'hopwire.yaml')
        // The section is added under the service, after its last key
        expect(on).toContain(
            '        public: true\n        auth:\n            basic: "ada:${HOPWIRE_BASIC_AUTH_HOOKS}"\n'
        )
        expect(parseConfig(on, 'hopwire.yaml', { HOPWIRE_BASIC_AUTH_HOOKS: 'secret' }).services[2]?.basicAuth).toBe(
            'ada:secret'
        )
    })

    it('writes the lists of log files and of allowed keys, and takes them away again', () => {
        const withLogs = editConfigText(
            example,
            inFile,
            withSetting(inFile, '0:logs', ['storage/logs/laravel.log', 'my logs/worker-*.log']),
            'hopwire.yaml'
        )
        expect(changedLines(example, withLogs).added).toEqual([
            '        logs:',
            '            - storage/logs/laravel.log',
            '            - my logs/worker-*.log',
        ])
        const logged = settingsOfConfig(parseConfig(withLogs), undefined)
        expect(logged.services[0]?.logs.map((log) => log.path)).toEqual([
            'storage/logs/laravel.log',
            'my logs/worker-*.log',
        ])

        // A changed list replaces the lines of the old one; an empty one takes the key away
        const one = editConfigText(
            withLogs,
            logged,
            withSetting(logged, '0:logs', ['my logs/worker-*.log']),
            'hopwire.yaml'
        )
        expect(one).not.toContain('            - storage/logs/laravel.log\n')
        expect(parseConfig(one).services[0]?.logs).toHaveLength(1)
        expect(editConfigText(one, settingsOfConfig(parseConfig(one), undefined), inFile, 'hopwire.yaml')).toBe(example)

        const shared = withSetting(inFile, 'share', true)
        const allowed = editConfigText(example, inFile, withSetting(shared, 'allow', [KEY]), 'hopwire.yaml')
        expect(changedLines(example, allowed).added).toEqual(['    share: true', '    allow:', `        - ${KEY}`])
        expect(parseConfig(allowed).allow).toEqual([KEY])
        const open = editConfigText(allowed, withSetting(shared, 'allow', [KEY]), shared, 'hopwire.yaml')
        expect(parseConfig(open).allow).toBeNull()
    })

    it('renames a service and changes it in the same save', () => {
        const wanted = withSetting(withSetting(inFile, '1:name', 'my backend'), '1:public', false)
        const edited = editConfigText(example, inFile, wanted, 'hopwire.yaml')

        // (public: true still stands under another service, so only the key shows as removed)
        expect(changedLines(example, edited)).toEqual({
            removed: ['    api:'],
            added: ['    my backend:', '        public: false'],
        })
        expect(edited.split('\n')).toHaveLength(example.split('\n').length)
        const config = parseConfig(edited)
        expect(config.services.map((service) => service.name)).toEqual(['web', 'my backend', 'hooks'])
        expect(config.services[1]).toMatchObject({ public: false, subdomain: 'demo-api' })
    })

    it('writes nothing for a key the file holds already, and refuses a file that is no longer YAML', () => {
        const onDisk = example.replace('    share: false', '    share: true')
        expect(editConfigText(onDisk, inFile, withSetting(inFile, 'share', true), 'hopwire.yaml')).toBe(onDisk)
        expect(() =>
            editConfigText('version: [1\n', inFile, withSetting(inFile, 'share', true), 'hopwire.yaml')
        ).toThrow('hopwire.yaml is no longer valid YAML; correct the file, then save again.')
    })

    it('fills a section that is a name with nothing under it, in the indent of the file', () => {
        const text = 'version: 1\np2p:\n  # share: true\nservices:\n  api:\n    local: http://127.0.0.1:3000\n'

        expect(setBoolean(text, ['p2p', 'share'], true, 'hopwire.yaml')).toBe(
            'version: 1\np2p:\n  share: true\n  # share: true\nservices:\n  api:\n    local: http://127.0.0.1:3000\n'
        )
        expect(setKey(text, ['p2p', 'allow'], [`- ${KEY}`], 'hopwire.yaml')).toContain(`p2p:\n  allow:\n    - ${KEY}\n`)
        expect(setBoolean('version: 1\nagent:\n', ['agent'], false, 'hopwire.yaml')).toBe('version: 1\nagent: false\n')
        // A file without a last newline gets one before the new line
        expect(setBoolean('version: 1', ['agent'], false, 'hopwire.yaml')).toBe('version: 1\nagent: false\n')
    })

    it('refuses what it cannot change, and leaves a text alone that has no such key', () => {
        expect(() => setBoolean('version: 1\np2p: [a]\n', ['p2p', 'share'], true, 'hopwire.yaml')).toThrow(
            'p2p.share in hopwire.yaml cannot be changed from here; change it in the file.'
        )
        expect(() => setBoolean('version: 1\nagent: [a]\n', ['agent'], true, 'hopwire.yaml')).toThrow(
            'agent in hopwire.yaml cannot be changed from here'
        )
        expect(removeKey('version: 1\n', ['p2p', 'allow'], 'hopwire.yaml')).toBe('version: 1\n')
    })

    it('writes a text plain when nothing in it could be read as something else', () => {
        expect(yamlText('storage/logs/laravel-*.log')).toBe('storage/logs/laravel-*.log')
        expect(yamlText('demo-api')).toBe('demo-api')
        expect(yamlText('true')).toBe('"true"')
        expect(yamlText('8080')).toBe('"8080"')
        expect(yamlText('my api')).toBe('my api')
        expect(yamlText('*.log')).toBe('"*.log"')
        expect(yamlText('- item')).toBe('"- item"')
        expect(yamlText('a: b')).toBe('"a: b"')
        expect(yamlText('# no comment')).toBe('"# no comment"')
        expect(yamlText('')).toBe('""')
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

    it('creates a file for hopwire http that hopwire up accepts, with every setting of the run', async () => {
        const file = path.join(dir, 'hopwire.yaml')
        const target = { file, shown: 'hopwire.yaml', urls: null }
        let settings = withSetting(withSetting(base, '0:name', 'my api'), 'share', true)
        settings = withSetting(withSetting(settings, 'allow', [KEY]), 'agent', false)
        settings = withSetting(settings, '0:logs', ['storage/logs/laravel.log'])

        await createConfigFile(target, settings)

        const config = parseConfig(await readFile(file, 'utf8'))
        expect(config).toMatchObject({ share: true, team: false, agent: false, captureWebSocket: true, allow: [KEY] })
        expect(config.services).toHaveLength(1)
        expect(config.services[0]).toMatchObject({ name: 'my api', public: false })
        expect(config.services[0]?.local.origin).toBe('http://127.0.0.1:3000')
        expect(config.services[0]?.logs.map((log) => log.path)).toEqual(['storage/logs/laravel.log'])

        // Never replaces a file
        await expect(createConfigFile(target, settings)).rejects.toThrow('hopwire.yaml exists already')
    })

    it('needs the edge of an account for a file with a public service, and writes its subdomain and Basic Auth', async () => {
        const target = { file: path.join(dir, 'hopwire.yaml'), shown: 'hopwire.yaml', urls: null }
        let settings = withSetting(withSetting(base, '0:public', true), '0:subdomain', 'ada')
        settings = withSetting(settings, '0:auth', 'ada:secret')

        await expect(createConfigFile(target, settings)).rejects.toThrow('run hopwire login first')
        await createConfigFile(
            {
                ...target,
                urls: { edgeUrl: new URL('wss://edge.hwr.test'), controlPlaneUrl: new URL('https://hopwire.test') },
            },
            settings
        )
        const text = await readFile(target.file, 'utf8')
        expect(text).toContain('basic: "ada:${HOPWIRE_BASIC_AUTH_API}"')
        const config = parseConfig(text, 'hopwire.yaml', { HOPWIRE_BASIC_AUTH_API: 'secret' })
        expect(config.services[0]).toMatchObject({ public: true, subdomain: 'ada', basicAuth: 'ada:secret' })
        expect(config.edgeUrl?.origin).toBe('wss://edge.hwr.test')
    })
})
