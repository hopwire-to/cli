import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeAccount } from '../src/account.js'
import { UsageError, run } from '../src/cli.js'
import { apiToken } from './control-plane.js'

/** `hopwire doctor`: a report about the installation that is printed and sent nowhere. */
describe('hopwire doctor', { timeout: 60_000 }, () => {
    let dir: string
    let home: string
    let lines: string[]
    const io = (env: NodeJS.ProcessEnv = {}) => ({
        print: (line: string) => lines.push(line),
        env: { HOPWIRE_HOME: home, ...env },
        cwd: dir,
    })
    const line = (label: string): string => lines.find((entry) => entry.startsWith(label.padEnd(13))) ?? ''

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-doctor-test-'))
        home = path.join(dir, 'home')
        lines = []
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('reports a machine that never ran hopwire, and creates nothing', async () => {
        expect(await run(['doctor'], io())).toBeNull()

        expect(line('Hopwire')).toMatch(/^Hopwire {6}\d+\.\d+\.\d+/)
        expect(line('Node.js')).toBe(`Node.js      ${process.version}`)
        expect(line('System')).toContain(`${process.platform} ${process.arch}`)
        expect(line('Data dir')).toBe(`Data dir     ${home} (missing)`)
        expect(line('Identity')).toContain('none yet')
        expect(line('Traffic log')).toContain('none yet')
        expect(line('Account')).toBe('Account      not logged in (only public mode needs an account)')
        expect(line('Config')).toContain('no hopwire.yaml in this directory')
        expect(line('Network')).toContain('not checked')
        expect(lines.join('\n')).toContain('Nothing was sent anywhere')
        // Looking is all it does: the data directory is still not there
        await expect(run(['doctor'], io())).resolves.toBeNull()
        expect(line('Data dir')).toContain('(missing)')
    })

    it('says where the machine is logged in, and never prints the API token', async () => {
        const token = apiToken('ada')
        await writeAccount(
            home,
            { apiToken: token, controlPlaneUrl: new URL('https://hopwire.example') },
            new URL('wss://edge.hwr.example')
        )

        await run(['doctor'], io())

        expect(line('Account')).toContain('logged in at https://hopwire.example, edge wss://edge.hwr.example')
        expect(lines.join('\n')).not.toContain(token)
        expect(lines.join('\n')).toContain('It holds no keys, no tokens and no traffic.')
    })

    it.skipIf(process.platform === 'win32')('names a file others on the machine can get at', async () => {
        await mkdir(home, { recursive: true, mode: 0o700 })
        await writeFile(path.join(home, 'identity.json'), '{}')
        await chmod(path.join(home, 'identity.json'), 0o644)

        await run(['doctor'], io())

        expect(line('Data dir')).toContain('present, mode 0700')
        expect(line('Identity')).toBe(
            'Identity     present, mode 0644: others on this machine can get at it; it should be 0600'
        )
    })

    it('checks the hopwire.yaml of the working directory the way hopwire up does', async () => {
        await writeFile(
            path.join(dir, 'hopwire.yaml'),
            'version: 1\nservices:\n    api:\n        local: http://127.0.0.1:3000\n    web:\n        local: http://127.0.0.1:3001\n'
        )
        await run(['doctor'], io())
        expect(line('Config')).toBe('Config       hopwire.yaml can be used: 2 services, 0 public, P2P sharing off')

        lines = []
        await writeFile(path.join(dir, 'hopwire.yaml'), 'services: 5\n')
        await run(['doctor'], io())
        expect(line('Config')).toMatch(/^Config {7}hopwire\.yaml cannot be used: hopwire\.yaml/)
    })

    describe('with --network', () => {
        let testnet: Testnet

        beforeEach(async () => {
            testnet = await createTestnet(3)
        })

        afterEach(async () => {
            await testnet.destroy()
        })

        it('asks the DHT and says whether direct P2P works', async () => {
            const bootstrap = testnet.bootstrap.map((node) => `${node.host}:${node.port}`).join(',')

            await run(['doctor', '--network'], io({ HOPWIRE_DHT_BOOTSTRAP: bootstrap }))

            expect(line('Network')).toMatch(/^Network {6}direct P2P (works|should work|will often fail)/)
            expect(lines.join('\n')).toContain('The network check joined the DHT for a moment')
        })
    })

    it('takes no arguments', async () => {
        await expect(run(['doctor', 'now'], io())).rejects.toThrow(UsageError)
    })
})
