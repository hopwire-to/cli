import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    accountFile,
    bindEdge,
    isApiToken,
    readAccount,
    boundEdge,
    isProfileName,
    listProfiles,
    profileName,
    readControlPlaneUrl,
    removeAccount,
    useProfile,
    writeAccount,
} from '../src/account.js'
import { HopwireError } from '../src/errors.js'
import { apiToken } from './control-plane.js'

describe('the stored account (config.json)', () => {
    let dir: string
    const token = apiToken('account')
    const mode = async (file: string): Promise<number> => (await stat(file)).mode & 0o777

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-account-test-'))
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('is nothing before a login', async () => {
        expect(await readAccount(dir)).toBeNull()
        expect(await readAccount(path.join(dir, 'missing'))).toBeNull()
        expect(await readControlPlaneUrl(dir)).toBeNull()
    })

    it('holds the API token and the origin of the control plane, readable for the owner only', async () => {
        const dataDir = path.join(dir, 'new', 'data')

        await writeAccount(dataDir, { apiToken: token, controlPlaneUrl: new URL('https://app.example.com/') })

        expect(accountFile(dataDir)).toBe(path.join(dataDir, 'config.json'))
        expect(await mode(accountFile(dataDir))).toBe(0o600)
        // A data directory that had to be created is the owner's alone
        expect(await mode(dataDir)).toBe(0o700)
        expect(JSON.parse(await readFile(accountFile(dataDir), 'utf8'))).toEqual({
            currentProfile: 'default',
            profiles: { default: { apiToken: token, controlPlaneUrl: 'https://app.example.com' } },
        })
        const account = await readAccount(dataDir)
        expect(account?.apiToken).toBe(token)
        expect(account?.controlPlaneUrl.origin).toBe('https://app.example.com')
        // No draft is left next to the file
        expect(await readdir(dataDir)).toEqual(['config.json'])
    })

    it('replaces an earlier account', async () => {
        await writeAccount(dir, { apiToken: token, controlPlaneUrl: new URL('https://app.example.com') })
        const other = apiToken('other')

        await writeAccount(dir, { apiToken: other, controlPlaneUrl: new URL('http://127.0.0.1:8089') })

        const account = await readAccount(dir)
        expect(account?.apiToken).toBe(other)
        expect(account?.controlPlaneUrl.origin).toBe('http://127.0.0.1:8089')
        expect(await mode(accountFile(dir))).toBe(0o600)
    })

    it('sets a file with wider permissions back to 0600 when it is used', async () => {
        await writeAccount(dir, { apiToken: token, controlPlaneUrl: new URL('https://app.example.com') })
        await chmod(accountFile(dir), 0o644)

        await readAccount(dir)

        expect(await mode(accountFile(dir))).toBe(0o600)
    })

    it.each([
        ['not JSON', 'hw_'],
        ['a list', '[]'],
        ['a token that is no text', '{"apiToken":null,"controlPlaneUrl":"https://app.example.com"}'],
        ['no URL', `{"apiToken":"${apiToken('x')}"}`],
        ['something that is not an API token', '{"apiToken":"secret","controlPlaneUrl":"https://app.example.com"}'],
        ['a URL with a path', `{"apiToken":"${apiToken('x')}","controlPlaneUrl":"https://app.example.com/api"}`],
        // The token would travel unencrypted
        [
            'an http URL on another machine',
            `{"apiToken":"${apiToken('x')}","controlPlaneUrl":"http://app.example.com"}`,
        ],
        [
            'an edge that is no ws:// or wss:// origin',
            `{"apiToken":"${apiToken('x')}","controlPlaneUrl":"https://app.example.com","edgeUrl":"https://edge.example.com"}`,
        ],
        [
            'an edge reached unencrypted on another machine',
            `{"apiToken":"${apiToken('x')}","controlPlaneUrl":"https://app.example.com","edgeUrl":"ws://edge.example.com"}`,
        ],
        ['profiles without a current one', `{"profiles":{"default":{"controlPlaneUrl":"https://app.example.com"}}}`],
        [
            'a profile name that is not one',
            `{"currentProfile":"default","profiles":{"../x":{"controlPlaneUrl":"https://app.example.com"}}}`,
        ],
        [
            'a damaged profile next to a good one',
            `{"currentProfile":"a","profiles":{"a":{"controlPlaneUrl":"https://app.example.com"},"b":{"apiToken":"secret","controlPlaneUrl":"https://app.example.com"}}}`,
        ],
        [
            'an organisation that is no text',
            `{"currentProfile":"a","profiles":{"a":{"controlPlaneUrl":"https://app.example.com","organisation":1}}}`,
        ],
    ])('refuses a file with %s and says what to do', async (_label, content) => {
        await writeFile(accountFile(dir), content)

        const failure = await readAccount(dir).catch((error: unknown) => error)

        expect(failure).toBeInstanceOf(HopwireError)
        expect((failure as Error).message).toBe(
            `The file ${accountFile(dir)} is damaged; run hopwire login again to replace it, or hopwire logout to remove it.`
        )
        await expect(readControlPlaneUrl(dir)).rejects.toBeInstanceOf(HopwireError)
    })

    it('loses its token by a logout and keeps the control plane, and says when there was no token', async () => {
        expect(await removeAccount(dir)).toBe(false)
        expect(await readdir(dir)).toEqual([])

        await writeAccount(dir, { apiToken: token, controlPlaneUrl: new URL('https://app.example.com') })
        expect(await removeAccount(dir)).toBe(true)

        // Logged out: the token is in no file any more, the URL of the control plane is still known
        expect(await readAccount(dir)).toBeNull()
        expect((await readControlPlaneUrl(dir))?.origin).toBe('https://app.example.com')
        expect(await readdir(dir)).toEqual(['config.json'])
        expect(await readFile(accountFile(dir), 'utf8')).not.toContain(token)
        expect(JSON.parse(await readFile(accountFile(dir), 'utf8'))).toEqual({
            currentProfile: 'default',
            profiles: { default: { controlPlaneUrl: 'https://app.example.com' } },
        })
        expect(await mode(accountFile(dir))).toBe(0o600)
        // A second logout finds no token
        expect(await removeAccount(dir)).toBe(false)
    })

    it('binds the connect tokens to the edge of the first public start, until the next login', async () => {
        await writeAccount(dir, { apiToken: token, controlPlaneUrl: new URL('https://app.example.com') })

        // The first public start binds its edge; every later one gets that edge back, whatever it asks for
        expect((await bindEdge(dir, new URL('wss://edge.example.com'))).origin).toBe('wss://edge.example.com')
        expect((await bindEdge(dir, new URL('wss://edge.attacker.example'))).origin).toBe('wss://edge.example.com')
        expect(JSON.parse(await readFile(accountFile(dir), 'utf8'))).toEqual({
            currentProfile: 'default',
            profiles: {
                default: {
                    apiToken: token,
                    controlPlaneUrl: 'https://app.example.com',
                    edgeUrl: 'wss://edge.example.com',
                },
            },
        })
        expect(await mode(accountFile(dir))).toBe(0o600)

        // A new login is what lets the account use another edge
        await writeAccount(dir, { apiToken: token, controlPlaneUrl: new URL('https://app.example.com') })
        expect((await bindEdge(dir, new URL('ws://127.0.0.1:8787'))).origin).toBe('ws://127.0.0.1:8787')
    })

    it('binds no edge for a machine that is not logged in', async () => {
        await expect(bindEdge(dir, new URL('wss://edge.example.com'))).rejects.toBeInstanceOf(HopwireError)
        expect(await readdir(dir)).toEqual([])
    })

    it('is removed as a whole by a logout when it is damaged', async () => {
        await writeFile(accountFile(dir), `damaged ${token}`)

        expect(await removeAccount(dir)).toBe(true)

        expect(await readdir(dir)).toEqual([])
    })

    it('knows the format of an API token', () => {
        expect(isApiToken(`hw_${'aB3'.repeat(13)}x`)).toBe(true)
        expect(isApiToken(`hw_${'a'.repeat(39)}`)).toBe(false)
        expect(isApiToken(`hw_${'a'.repeat(41)}`)).toBe(false)
        expect(isApiToken(`hw_${'a'.repeat(39)}-`)).toBe(false)
        expect(isApiToken(`HW_${'a'.repeat(40)}`)).toBe(false)
        expect(isApiToken(`hw_${'a'.repeat(40)}\n`)).toBe(false)
        expect(isApiToken('')).toBe(false)
    })

    describe('with profiles', () => {
        const acme = apiToken('acme')
        const own = apiToken('own')
        const cp = new URL('https://app.example.com')

        it('reads a config.json of a CLI before profiles as the profile default and rewrites it on the next write', async () => {
            await writeFile(
                accountFile(dir),
                JSON.stringify({ apiToken: own, controlPlaneUrl: cp.origin, edgeUrl: 'wss://edge.example.com' })
            )

            expect((await readAccount(dir))?.apiToken).toBe(own)
            expect((await boundEdge(dir))?.origin).toBe('wss://edge.example.com')
            expect(await profileName(dir)).toBe('default')

            await writeAccount({ dataDir: dir, profile: 'acme' }, { apiToken: acme, controlPlaneUrl: cp })

            expect(JSON.parse(await readFile(accountFile(dir), 'utf8'))).toEqual({
                currentProfile: 'acme',
                profiles: {
                    acme: { apiToken: acme, controlPlaneUrl: cp.origin },
                    default: { apiToken: own, controlPlaneUrl: cp.origin, edgeUrl: 'wss://edge.example.com' },
                },
            })
            expect(await mode(accountFile(dir))).toBe(0o600)
        })

        it('keeps a login per profile; a login makes its profile current, a named profile is for one command', async () => {
            await writeAccount(dir, { apiToken: own, controlPlaneUrl: cp }, null, { organisation: 'Me', plan: 'free' })
            await writeAccount({ dataDir: dir, profile: 'acme' }, { apiToken: acme, controlPlaneUrl: cp }, null, {
                organisation: 'Acme GmbH',
                plan: 'team',
            })

            expect((await readAccount(dir))?.apiToken).toBe(acme)
            expect((await readAccount({ dataDir: dir, profile: 'default' }))?.apiToken).toBe(own)
            expect((await readAccount({ dataDir: dir, profile: null }))?.apiToken).toBe(acme)

            expect(await useProfile(dir, 'default')).toBe(true)
            expect((await readAccount(dir))?.apiToken).toBe(own)
            expect(await useProfile(dir, 'missing')).toBe(false)

            const listed = await listProfiles(dir)
            expect(
                listed.map(({ name, current, loggedIn, organisation, plan }) => ({
                    name,
                    current,
                    loggedIn,
                    organisation,
                    plan,
                }))
            ).toEqual([
                { name: 'acme', current: false, loggedIn: true, organisation: 'Acme GmbH', plan: 'team' },
                { name: 'default', current: true, loggedIn: true, organisation: 'Me', plan: 'free' },
            ])
            // Listing never hands out a token
            expect(JSON.stringify(listed)).not.toContain('hw_')
        })

        it('refuses a profile that is named but not there, and says how to create it', async () => {
            await writeAccount(dir, { apiToken: own, controlPlaneUrl: cp })

            await expect(readAccount({ dataDir: dir, profile: 'acme' })).rejects.toThrow(
                'There is no profile "acme" on this machine; run hopwire login --profile acme to create it'
            )
        })

        it('binds the edge per profile', async () => {
            await writeAccount(dir, { apiToken: own, controlPlaneUrl: cp })
            await writeAccount({ dataDir: dir, profile: 'acme' }, { apiToken: acme, controlPlaneUrl: cp })
            const ownRef = { dataDir: dir, profile: 'default' }
            const acmeRef = { dataDir: dir, profile: 'acme' }

            expect((await bindEdge(ownRef, new URL('wss://edge-a.example.com'))).origin).toBe(
                'wss://edge-a.example.com'
            )
            expect(await boundEdge(acmeRef)).toBeNull()
            expect((await bindEdge(acmeRef, new URL('wss://edge-b.example.com'))).origin).toBe(
                'wss://edge-b.example.com'
            )

            expect((await boundEdge(ownRef))?.origin).toBe('wss://edge-a.example.com')
            expect((await boundEdge(acmeRef))?.origin).toBe('wss://edge-b.example.com')
            // A new login of one profile clears its binding only
            await writeAccount(acmeRef, { apiToken: acme, controlPlaneUrl: cp })
            expect(await boundEdge(acmeRef)).toBeNull()
            expect((await boundEdge(ownRef))?.origin).toBe('wss://edge-a.example.com')
        })

        it('logs one profile out and keeps the others', async () => {
            await writeAccount(dir, { apiToken: own, controlPlaneUrl: cp })
            await writeAccount({ dataDir: dir, profile: 'acme' }, { apiToken: acme, controlPlaneUrl: cp })

            expect(await removeAccount({ dataDir: dir, profile: 'acme' })).toBe(true)

            expect(await readAccount({ dataDir: dir, profile: 'acme' })).toBeNull()
            expect((await readAccount({ dataDir: dir, profile: 'default' }))?.apiToken).toBe(own)
            expect(await readFile(accountFile(dir), 'utf8')).not.toContain(acme)
            // The control plane of the profile stays for the next login
            expect((await readControlPlaneUrl({ dataDir: dir, profile: 'acme' }))?.origin).toBe(cp.origin)
        })

        it('gives a new profile the control plane of the current one', async () => {
            await writeAccount(dir, { apiToken: own, controlPlaneUrl: new URL('http://127.0.0.1:8089') })

            expect((await readControlPlaneUrl({ dataDir: dir, profile: 'acme' }))?.origin).toBe('http://127.0.0.1:8089')
        })

        it('knows a profile name', () => {
            expect(isProfileName('default')).toBe(true)
            expect(isProfileName('acme-2_x')).toBe(true)
            expect(isProfileName('A'.repeat(32))).toBe(true)
            expect(isProfileName('A'.repeat(33))).toBe(false)
            expect(isProfileName('-acme')).toBe(false)
            expect(isProfileName('../x')).toBe(false)
            expect(isProfileName('')).toBe(false)
        })
    })
})
