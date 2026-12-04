import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigError, loadConfig, parseConfig } from '../src/config.js'
import { HopwireError } from '../src/errors.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'B'.repeat(64)

/** The error `parseConfig` throws for a text; the test fails when it throws none. */
function refusal(text: string): ConfigError {
    try {
        parseConfig(text, 'hopwire.yaml')
    } catch (error) {
        if (error instanceof ConfigError) {
            return error
        }
        throw error
    }
    throw new Error('Expected the config to be refused')
}

const MINIMAL = `
version: 1
services:
    web:
        local: http://127.0.0.1:3000
`

describe('hopwire.yaml', () => {
    it('reads every field of the format', () => {
        const config = parseConfig(`
version: 1
inspector:
    port: 4050
edge:
    url: ws://127.0.0.1:8787
controlPlane:
    url: https://app.example.com
p2p:
    share: true
    allow:
        - ${KEY_A}
        - ${KEY_B}
services:
    web:
        local: http://127.0.0.1:3000
    api:
        local: http://localhost:8080
        public: true
        subdomain: my-api
        auth:
            basic: demo:se:cret
    hooks:
        local: http://[::1]:9000
        public: true
`)

        expect(config.inspectorPort).toBe(4050)
        expect(config.edgeUrl?.origin).toBe('ws://127.0.0.1:8787')
        expect(config.controlPlaneUrl?.origin).toBe('https://app.example.com')
        expect(config.share).toBe(true)
        // Keys are compared in lower case
        expect(config.allow).toEqual([KEY_A, KEY_B.toLowerCase()])
        expect(config.services.map((service) => ({ ...service, local: service.local.origin }))).toEqual([
            {
                name: 'web',
                local: 'http://127.0.0.1:3000',
                public: false,
                subdomain: null,
                basicAuth: null,
                logs: [],
                webhooks: [],
            },
            {
                name: 'api',
                local: 'http://localhost:8080',
                public: true,
                subdomain: 'my-api',
                basicAuth: 'demo:se:cret',
                logs: [],
                webhooks: [],
            },
            {
                name: 'hooks',
                local: 'http://[::1]:9000',
                public: true,
                subdomain: null,
                basicAuth: null,
                logs: [],
                webhooks: [],
            },
        ])
    })

    it('reads the signing secrets of webhooks as names of environment variables, never as secrets', () => {
        const config = parseConfig(`
version: 1
services:
    api:
        local: http://127.0.0.1:3000
        webhooks:
            stripe: STRIPE_WEBHOOK_SECRET
            github: GITHUB_WEBHOOK_SECRET
`)
        expect(config.services[0]?.webhooks).toEqual([
            { provider: 'stripe', variable: 'STRIPE_WEBHOOK_SECRET' },
            { provider: 'github', variable: 'GITHUB_WEBHOOK_SECRET' },
        ])
        expect(parseConfig(MINIMAL).services[0]?.webhooks).toEqual([])

        const service = 'version: 1\nservices:\n    api:\n        local: http://127.0.0.1:3000\n'
        const secret = refusal(`${service}        webhooks: { stripe: whsec_abc+/= }\n`)
        expect(secret.message).toContain('services.api.webhooks.stripe')
        expect(secret.message).toContain('the secret itself does not belong in this file')
        expect(secret.message).not.toContain('whsec_abc')
        expect(refusal(`${service}        webhooks: { mailchimp: X }\n`).message).toContain(
            'services.api.webhooks.mailchimp'
        )
        expect(refusal(`${service}        webhooks: [stripe]\n`).message).toContain('services.api.webhooks')
    })

    it('fills in the defaults: inspector on 4040, nothing shared, nothing public', () => {
        expect(parseConfig(MINIMAL)).toMatchObject({
            inspectorPort: 4040,
            edgeUrl: null,
            controlPlaneUrl: null,
            share: false,
            allow: null,
            team: false,
            agent: null,
            captureWebSocket: true,
            services: [{ name: 'web', public: false, subdomain: null, basicAuth: null }],
        })
    })

    it('reads capture.websocket, which turns the recording of WebSocket messages off', () => {
        expect(parseConfig(`${MINIMAL}\ncapture: { websocket: false }\n`)).toMatchObject({ captureWebSocket: false })
        expect(parseConfig(`${MINIMAL}\ncapture: { websocket: true }\n`)).toMatchObject({ captureWebSocket: true })
        expect(parseConfig(`${MINIMAL}\ncapture: {}\n`)).toMatchObject({ captureWebSocket: true })
        expect(() => parseConfig(`${MINIMAL}\ncapture: { websocket: 'no' }\n`)).toThrow(/capture\.websocket/)
        expect(() => parseConfig(`${MINIMAL}\ncapture: { bodies: false }\n`)).toThrow(/capture/)
    })

    it('reads the log files of a service, p2p.shareLogs and capture.logRequestId (phase 15)', () => {
        const config = parseConfig(`
version: 1
capture:
    logRequestId: true
p2p:
    share: true
    shareLogs: true
services:
    api:
        local: http://127.0.0.1:8000
        logs:
            - storage/logs/laravel.log
            - path: storage/logs/laravel-*.log
              name: daily
            - /var/log/worker.log
`)
        expect(config).toMatchObject({ shareLogs: true, logRequestId: true })
        expect(config.services[0]?.logs).toEqual([
            { path: 'storage/logs/laravel.log', name: 'laravel' },
            { path: 'storage/logs/laravel-*.log', name: 'daily' },
            { path: '/var/log/worker.log', name: 'worker' },
        ])
        expect(parseConfig(MINIMAL)).toMatchObject({ shareLogs: false, logRequestId: false })
    })

    it('refuses log files it cannot follow and sharing them without p2p.share', () => {
        const service = (logs: string): string =>
            `version: 1\nservices:\n    api:\n        local: http://127.0.0.1:8000\n        logs: ${logs}\n`
        expect(() => parseConfig(service('storage/logs/laravel.log'))).toThrow(/services\.api\.logs must be a list/)
        expect(() => parseConfig(service('["logs/*/laravel.log"]'))).toThrow(
            /services\.api\.logs\[0\] must be the path/
        )
        expect(() => parseConfig(service('[""]'))).toThrow(/services\.api\.logs\[0\] must be the path/)
        expect(() => parseConfig(service('[a/laravel.log, b/laravel.log]'))).toThrow(/logs\[1\] is named laravel/)
        expect(() => parseConfig(service('[{ path: a.log, file: b }]'))).toThrow(/logs\[0\]\.file is not a key/)
        expect(() => parseConfig(`${service('[a.log]')}p2p: { shareLogs: true }\n`)).toThrow(
            /p2p\.shareLogs needs p2p\.share/
        )
        expect(() => parseConfig(`${MINIMAL}\np2p: { share: true, shareLogs: true }\n`)).toThrow(
            /needs a service with logs/
        )
    })

    it("reads p2p.allowAgents, which marks the shared exchanges for teammates' agents", () => {
        expect(parseConfig(`${MINIMAL}\np2p: { share: true, allowAgents: true }\n`)).toMatchObject({
            allowAgents: true,
        })
        expect(parseConfig(MINIMAL)).toMatchObject({ allowAgents: false })
    })

    it('reads agent, which turns the agent socket on or off for hopwire up', () => {
        expect(parseConfig(`${MINIMAL}\nagent: false\n`)).toMatchObject({ agent: false })
        expect(parseConfig(`${MINIMAL}\nagent: true\n`)).toMatchObject({ agent: true })
    })

    it('reads p2p.team, which shares with the team of the account only', () => {
        expect(parseConfig(`${MINIMAL}\np2p: { share: true, team: true }\n`)).toMatchObject({
            share: true,
            team: true,
            allow: null,
        })
        expect(parseConfig(`${MINIMAL}\np2p: { share: true, team: false, allow: ['${KEY_A}'] }\n`)).toMatchObject({
            team: false,
            allow: [KEY_A],
        })
    })

    it('keeps the services in the order of the file', () => {
        const config = parseConfig(`
version: 1
services:
    zeta: { local: 'http://127.0.0.1:1' }
    alpha: { local: 'http://127.0.0.1:2' }
    mid: { local: 'http://127.0.0.1:3' }
`)

        expect(config.services.map((service) => service.name)).toEqual(['zeta', 'alpha', 'mid'])
    })

    it('keeps the order of the file for services that are named by a number', () => {
        // JavaScript lists the keys of an object that look like whole numbers first; the file decides here
        const config = parseConfig(`
version: 1
services:
    web: { local: 'http://127.0.0.1:3000' }
    8080: { local: 'http://127.0.0.1:8080' }
    api: { local: 'http://127.0.0.1:4000' }
    3001: { local: 'http://127.0.0.1:3001' }
    "7": { local: 'http://127.0.0.1:7000' }
`)

        expect(config.services.map((service) => [service.name, service.local.port])).toEqual([
            ['web', '3000'],
            ['8080', '8080'],
            ['api', '4000'],
            ['3001', '3001'],
            ['7', '7000'],
        ])
    })

    it('reads names that an object would trip over', () => {
        const config = parseConfig(`
version: 1
services:
    toString: { local: 'http://127.0.0.1:1' }
    __proto__: { local: 'http://127.0.0.1:2' }
    constructor: { local: 'http://127.0.0.1:3' }
    true: { local: 'http://127.0.0.1:4' }
`)

        expect(config.services.map((service) => [service.name, service.local.port])).toEqual([
            ['toString', '1'],
            ['__proto__', '2'],
            ['constructor', '3'],
            ['true', '4'],
        ])
    })

    it('takes a subdomain and auth.basic on a service that is not public, and inspector port 0', () => {
        const config = parseConfig(`
version: 1
inspector: { port: 0 }
p2p: { allow: ['${KEY_A}'] }
services:
    web:
        local: http://127.0.0.1:3000
        subdomain: my-web
        auth: { basic: 'demo:secret' }
`)

        // Neither needs the edge: they only count once the service is made public
        expect(config.edgeUrl).toBeNull()
        expect(config.inspectorPort).toBe(0)
        expect(config.share).toBe(false)
        expect(config.services[0]).toMatchObject({ public: false, subdomain: 'my-web', basicAuth: 'demo:secret' })
    })

    describe('names the offending field', () => {
        it.each([
            ['an unknown key at the top', `${MINIMAL}\nlogging: true\n`, 'logging'],
            ['an unknown key of the inspector', `${MINIMAL}\ninspector: { host: 0.0.0.0 }\n`, 'inspector.host'],
            ['an unknown key of the edge', `${MINIMAL}\nedge: { token: abc }\n`, 'edge.token'],
            ['an unknown key of the control plane', `${MINIMAL}\ncontrolPlane: { token: abc }\n`, 'controlPlane.token'],
            ['an unknown key of p2p', `${MINIMAL}\np2p: { relay: true }\n`, 'p2p.relay'],
            [
                'an unknown key of a service',
                'version: 1\nservices:\n    web:\n        local: http://127.0.0.1:3000\n        port: 3000\n',
                'services.web.port',
            ],
            [
                'an unknown key of auth',
                'version: 1\nservices:\n    web:\n        local: http://127.0.0.1:3000\n        auth: { bearer: abc }\n',
                'services.web.auth.bearer',
            ],
            ['a missing version', 'services:\n    web: { local: "http://127.0.0.1:3000" }\n', 'version'],
            ['a wrong version', MINIMAL.replace('version: 1', 'version: 2'), 'version'],
            ['a version as text', MINIMAL.replace('version: 1', 'version: "1"'), 'version'],
            ['an inspector port that is no port', `${MINIMAL}\ninspector: { port: 70000 }\n`, 'inspector.port'],
            ['an inspector port as text', `${MINIMAL}\ninspector: { port: "4040" }\n`, 'inspector.port'],
            ['an inspector that is no mapping', `${MINIMAL}\ninspector: 4040\n`, 'inspector'],
            ['an edge URL over http', `${MINIMAL}\nedge: { url: "http://127.0.0.1:8787" }\n`, 'edge.url'],
            ['an edge URL with a path', `${MINIMAL}\nedge: { url: "wss://edge.example.com/x" }\n`, 'edge.url'],
            [
                'an unencrypted edge URL on another machine',
                `${MINIMAL}\nedge: { url: "ws://edge.example.com" }\n`,
                'edge.url',
            ],
            [
                'a control-plane URL that is none',
                `${MINIMAL}\ncontrolPlane: { url: "app.example.com" }\n`,
                'controlPlane.url',
            ],
            [
                'an unencrypted control-plane URL on another machine',
                `${MINIMAL}\ncontrolPlane: { url: "http://app.example.com" }\n`,
                'controlPlane.url',
            ],
            ['a share that is no boolean', `${MINIMAL}\np2p: { share: yes }\n`, 'p2p.share'],
            ['an agent that is no boolean', `${MINIMAL}\nagent: off\n`, 'agent'],
            ['an allow that is no list', `${MINIMAL}\np2p: { allow: ${KEY_A} }\n`, 'p2p.allow'],
            ['an empty allow list', `${MINIMAL}\np2p: { allow: [] }\n`, 'p2p.allow'],
            ['an allowed key that is none', `${MINIMAL}\np2p: { allow: ['${KEY_A}', 'abc'] }\n`, 'p2p.allow[1]'],
            ['a team that is no boolean', `${MINIMAL}\np2p: { share: true, team: acme }\n`, 'p2p.team'],
            ['a team without sharing', `${MINIMAL}\np2p: { team: true }\n`, 'p2p.team'],
            ['allowAgents without sharing', `${MINIMAL}\np2p: { allowAgents: true }\n`, 'p2p.allowAgents'],
            [
                'an allowAgents that is no boolean',
                `${MINIMAL}\np2p: { share: true, allowAgents: 1 }\n`,
                'p2p.allowAgents',
            ],
            [
                'a team next to an allowlist',
                `${MINIMAL}\np2p: { share: true, team: true, allow: ['${KEY_A}'] }\n`,
                'p2p.allow',
            ],
            ['no services', 'version: 1\n', 'services'],
            ['an empty services mapping', 'version: 1\nservices: {}\n', 'services'],
            ['services as a list', 'version: 1\nservices:\n    - local: http://127.0.0.1:3000\n', 'services'],
            ['a service without settings', 'version: 1\nservices:\n    web:\n', 'services.web'],
            [
                'a service without a local URL',
                'version: 1\nservices:\n    web: { public: false }\n',
                'services.web.local',
            ],
            ['a local URL on another machine', MINIMAL.replace('127.0.0.1', '192.168.1.20'), 'services.web.local'],
            ['a local URL on a public host', MINIMAL.replace('127.0.0.1:3000', 'example.com'), 'services.web.local'],
            ['a local URL over https', MINIMAL.replace('http:', 'https:'), 'services.web.local'],
            ['a local URL with a path', MINIMAL.replace(':3000', ':3000/api'), 'services.web.local'],
            ['a local URL with credentials', MINIMAL.replace('127.0.0.1', 'me:pw@127.0.0.1'), 'services.web.local'],
            [
                'a local URL that is a port number',
                MINIMAL.replace('http://127.0.0.1:3000', '3000'),
                'services.web.local',
            ],
            ['a public that is no boolean', `${MINIMAL}        public: "true"\n`, 'services.web.public'],
            ['a subdomain in upper case', `${MINIMAL}        subdomain: MyApp\n`, 'services.web.subdomain'],
            ['a subdomain of two characters', `${MINIMAL}        subdomain: ab\n`, 'services.web.subdomain'],
            ['a subdomain with a dot', `${MINIMAL}        subdomain: my.app\n`, 'services.web.subdomain'],
            ['a subdomain that ends with a hyphen', `${MINIMAL}        subdomain: my-app-\n`, 'services.web.subdomain'],
            [
                'a subdomain in the space of random names',
                `${MINIMAL}        subdomain: t-mine\n`,
                'services.web.subdomain',
            ],
            ['a reserved subdomain', `${MINIMAL}        subdomain: admin\n`, 'services.web.subdomain'],
            ['a subdomain that is a number', `${MINIMAL}        subdomain: 12345\n`, 'services.web.subdomain'],
            ['credentials without a colon', `${MINIMAL}        auth: { basic: demo }\n`, 'services.web.auth.basic'],
            [
                'credentials without a password',
                `${MINIMAL}        auth: { basic: "demo:" }\n`,
                'services.web.auth.basic',
            ],
            ['an auth that is no mapping', `${MINIMAL}        auth: demo:secret\n`, 'services.web.auth'],
            [
                'a service name that is not a plain word',
                'version: 1\nservices:\n    "my app": { port: 1 }\n',
                'services["my app"].port',
            ],
            [
                'a service name with a dot',
                'version: 1\nservices:\n    my.app: { port: 1 }\n',
                'services["my.app"].port',
            ],
            [
                'an empty service name',
                'version: 1\nservices:\n    "": { local: "http://127.0.0.1:1" }\n',
                'services[""]',
            ],
        ])('%s', (_, text, fieldPath) => {
            const error = refusal(text)

            expect(error.path).toBe(fieldPath)
            // One sentence that starts with the file and the path of the field
            expect(error.message.startsWith(`hopwire.yaml: ${fieldPath} `)).toBe(true)
            expect(error.message.endsWith('.')).toBe(true)
            expect(error.message).not.toContain('\n')
        })
    })

    it('says what a field has to be', () => {
        expect(refusal(MINIMAL.replace('127.0.0.1', '10.0.0.5')).message).toBe(
            'hopwire.yaml: services.web.local must be an http URL on this machine without a path, for example http://127.0.0.1:3000; Hopwire only forwards to loopback addresses.'
        )
        expect(refusal(MINIMAL.replace('version: 1', 'version: 3')).message).toBe(
            'hopwire.yaml: version must be 1, the only version of the format this tunnel reads.'
        )
        expect(refusal(`${MINIMAL}        ports: [1]\n`).message).toBe(
            'hopwire.yaml: services.web.ports is not a key Hopwire knows; a service takes local, public, subdomain, auth, logs and webhooks.'
        )
        expect(refusal(`${MINIMAL}        subdomain: My_App\n`).message).toContain(
            'services.web.subdomain must be 3 to 63 lowercase letters, digits or hyphens'
        )
    })

    it('needs the URL of the edge as soon as a service is public', () => {
        const error = refusal(`${MINIMAL}        public: true\n`)

        expect(error.path).toBe('edge.url')
        expect(error.message).toContain('edge.url is missing, and a service is public')
        expect(() =>
            parseConfig(`${MINIMAL}        public: true\nedge: { url: "wss://edge.example.com" }\n`)
        ).not.toThrow()
    })

    it('refuses the same subdomain for two public services, and takes it when only one of them is public', () => {
        const two = (secondPublic: boolean): string => `
version: 1
edge: { url: 'ws://127.0.0.1:8787' }
services:
    one: { local: 'http://127.0.0.1:1', public: true, subdomain: my-app }
    two: { local: 'http://127.0.0.1:2', public: ${secondPublic}, subdomain: my-app }
`
        const error = refusal(two(true))

        expect(error.path).toBe('services.two.subdomain')
        expect(error.message).toContain('is also the subdomain of the service one')
        expect(() => parseConfig(two(false))).not.toThrow()
    })

    it('never repeats the credentials of auth.basic in an error', () => {
        const error = refusal(`${MINIMAL}        auth: { basic: "hunter2-without-colon" }\n`)

        expect(error.path).toBe('services.web.auth.basic')
        expect(error.message).not.toContain('hunter2')
    })

    describe('a password of auth.basic from the environment', () => {
        const withReference = (value: string): string => `${MINIMAL}        auth: { basic: "${value}" }\n`
        const refused = (text: string, env: NodeJS.ProcessEnv): ConfigError => {
            try {
                parseConfig(text, 'hopwire.yaml', env)
            } catch (error) {
                if (error instanceof ConfigError) {
                    return error
                }
                throw error
            }
            throw new Error('Expected the config to be refused')
        }

        it('resolves user:${NAME} from the environment', () => {
            const text = withReference('ada:${WEB_PASSWORD}')
            expect(parseConfig(text, 'hopwire.yaml', { WEB_PASSWORD: 'hunter2' }).services[0]?.basicAuth).toBe(
                'ada:hunter2'
            )
            // A value with a dollar sign is taken as it is
            expect(parseConfig(text, 'hopwire.yaml', { WEB_PASSWORD: '${X}' }).services[0]?.basicAuth).toBe('ada:${X}')
        })

        it('leaves the reference as it stands when nothing is resolved', () => {
            expect(parseConfig(withReference('ada:${WEB_PASSWORD}'), 'hopwire.yaml', null).services[0]?.basicAuth).toBe(
                'ada:${WEB_PASSWORD}'
            )
        })

        it('names the variable and the service of a missing or empty variable, never a value', () => {
            for (const env of [{}, { WEB_PASSWORD: '' }]) {
                const error = refused(withReference('ada:${WEB_PASSWORD}'), env)
                expect(error.path).toBe('services.web.auth.basic')
                expect(error.message).toContain('WEB_PASSWORD')
                expect(error.message).toContain('not set or empty')
            }
            const error = refused(withReference('ada:${WEB_PASSWORD}'), { WEB_PASSWORD: 'bad\u0007secret' })
            expect(error.message).toContain('WEB_PASSWORD')
            expect(error.message).not.toContain('secret')
        })

        it('keeps a password written as text', () => {
            expect(parseConfig(withReference('ada:plain$text'), 'hopwire.yaml', {}).services[0]?.basicAuth).toBe(
                'ada:plain$text'
            )
        })

        it.each([
            ['lowercase', 'ada:${web_password}'],
            ['text around it', 'ada:pre${WEB_PASSWORD}'],
            ['two references', 'ada:${A}${B}'],
            ['an unclosed brace', 'ada:${WEB_PASSWORD'],
            ['an empty name', 'ada:${}'],
            ['a leading digit', 'ada:${1PASSWORD}'],
        ])('refuses a reference with %s', (_, value) => {
            const error = refused(withReference(value), { A: 'a', B: 'b', WEB_PASSWORD: 'x' })
            expect(error.path).toBe('services.web.auth.basic')
            expect(error.message).toContain('user:${NAME}')
        })
    })

    it('reads the example file of the repository: three services, two public, one with basic auth', async () => {
        const text = await readFile(new URL('../../../hopwire.example.yaml', import.meta.url), 'utf8')

        const config = parseConfig(text, 'hopwire.example.yaml')

        expect(config).toMatchObject({ inspectorPort: 4040, controlPlaneUrl: null, share: false, allow: null })
        expect(config.edgeUrl?.origin).toBe('ws://127.0.0.1:8787')
        expect(config.services.map((service) => [service.name, service.public, service.subdomain])).toEqual([
            ['web', false, null],
            ['api', true, 'demo-api'],
            ['hooks', true, null],
        ])
        // A placeholder, and only on the one service
        expect(config.services.map((service) => service.basicAuth)).toEqual([null, 'demo:change-me', null])
    })

    it.each([
        ['an empty file', ''],
        ['a file with comments only', '# nothing yet\n'],
        ['a list', '- version: 1\n'],
        ['a plain text', 'hello\n'],
    ])('refuses %s as a whole', (_, text) => {
        const error = refusal(text)

        expect(error.path).toBeNull()
        expect(error.message.startsWith('hopwire.yaml ')).toBe(true)
    })

    it('reports a syntax error with its line, in one sentence and without quoting the file', () => {
        const error = refusal('version: 1\nservices:\n    web:\n        auth: { basic: "demo:hunter2"\n    api: [\n')

        expect(error.path).toBeNull()
        expect(error.message).toMatch(/^hopwire\.yaml is not valid YAML: .* at line \d+, column \d+/)
        expect(error.message).not.toContain('\n')
        expect(error.message).not.toContain('hunter2')
    })

    it('does not repeat a name the YAML parser quotes from the file', () => {
        // An alias without its anchor: the parser names it in its message
        const error = refusal(`${MINIMAL}        auth: { basic: *hunter2 }\n`)

        expect(error.message).toBe(
            'hopwire.yaml is not valid YAML: an alias (*name) has no anchor, or aliases are nested too deep; correct the file and start again.'
        )
        expect(error.message).not.toContain('hunter2')
    })

    it('reads anchors and aliases, and refuses aliases that expand without end', () => {
        const config = parseConfig(`
version: 1
services:
    web: &service
        local: http://127.0.0.1:3000
    api: *service
`)
        expect(config.services.map((service) => service.local.origin)).toEqual([
            'http://127.0.0.1:3000',
            'http://127.0.0.1:3000',
        ])

        const bomb = `a: &a [x, x, x, x, x, x, x, x, x, x]
b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]
c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]
d: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]
version: 1
`
        expect(refusal(bomb).message).toContain('aliases are nested too deep')
    })

    it('refuses a key that is given twice', () => {
        const error = refusal(`${MINIMAL}    web:\n        local: http://127.0.0.1:3001\n`)

        expect(error.message).toMatch(/is not valid YAML: Map keys must be unique at line 6, column 5;/)
    })

    it.each([
        ['a number and the same number in quotes', '1', '"1"', 'services.1'],
        ['a quoted name and a boolean', '"true"', 'true', 'services.true'],
        ['an empty key and an empty name', '~', '""', 'services[""]'],
    ])('refuses a service name that is given twice as %s', (_what, first, second, field) => {
        // Two keys for YAML, one name: the first service must not vanish without a word
        const error = refusal(`
version: 1
services:
    ${first}: { local: 'http://127.0.0.1:3000' }
    ${second}: { local: 'http://127.0.0.1:3001' }
`)

        expect(error.path).toBe(field)
        expect(error.message).toBe(
            `hopwire.yaml: ${field} is given twice; a number and the same number in quotes are one service name, so give each service its own.`
        )
    })

    it('refuses a service whose key is a list or a mapping', () => {
        const error = refusal(`
version: 1
services:
    ? [web, api]
    : { local: 'http://127.0.0.1:3000' }
`)

        expect(error.message).toBe(
            'hopwire.yaml: services has a key that is a list or a mapping; name each service with one plain word or number.'
        )
    })

    describe('the file', () => {
        let dir: string

        beforeEach(async () => {
            dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-config-test-'))
        })

        afterEach(async () => {
            await rm(dir, { recursive: true, force: true })
        })

        it('is read from the path given, and errors carry that path', async () => {
            const file = path.join(dir, 'hopwire.yaml')
            await writeFile(file, MINIMAL)
            expect((await loadConfig(file, false)).services).toHaveLength(1)

            await writeFile(file, MINIMAL.replace('version: 1', 'version: 9'))
            await expect(loadConfig(file, false)).rejects.toThrow(`${file}: version must be 1`)
        })

        it('says how to go on when there is no file', async () => {
            const missing = path.join(dir, 'hopwire.yaml')

            const unnamed = await loadConfig(missing, false).catch((error: unknown) => error)
            expect(unnamed).toBeInstanceOf(HopwireError)
            expect((unnamed as HopwireError).message).toBe(
                'There is no hopwire.yaml in this directory; create one with hopwire init, or name a file with --config <path>.'
            )

            const named = await loadConfig(missing, true).catch((error: unknown) => error)
            expect((named as HopwireError).message).toBe(
                `The config file ${missing} does not exist; check the path given to --config.`
            )
        })

        it('says when the path is not a readable file', async () => {
            const error = await loadConfig(dir, true).catch((caught: unknown) => caught)

            expect(error).toBeInstanceOf(HopwireError)
            expect((error as HopwireError).message).toBe(
                `The config file ${dir} cannot be read (EISDIR); check that it is a readable file.`
            )
        })
    })
})
