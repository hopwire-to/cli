import dgram from 'node:dgram'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeAccount } from '../src/account.js'
import { UsageError, run } from '../src/cli.js'
import { FakeControlPlane, apiToken } from './control-plane.js'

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

    it('names the profile once there is more than one, and reports the one --profile names', async () => {
        await writeAccount(home, { apiToken: apiToken('ada'), controlPlaneUrl: new URL('https://hopwire.example') })
        await writeAccount(
            { dataDir: home, profile: 'acme' },
            { apiToken: apiToken('acme'), controlPlaneUrl: new URL('https://acme.example') },
            new URL('wss://edge.acme.example')
        )

        await run(['doctor'], io())
        expect(line('Account')).toContain(
            'logged in at https://acme.example, profile acme (2 on this machine), edge wss://edge.acme.example'
        )

        lines = []
        await run(['doctor', '--profile', 'default'], io())
        expect(line('Account')).toContain(
            'logged in at https://hopwire.example, profile default (2 on this machine), edge not bound yet'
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

    /** Runs `work` with the environment of a local DHT testnet */
    const withDht = async (work: (env: NodeJS.ProcessEnv) => Promise<unknown>): Promise<void> => {
        const net = await createTestnet(3)
        try {
            await work({ HOPWIRE_DHT_BOOTSTRAP: net.bootstrap.map((node) => `${node.host}:${node.port}`).join(',') })
        } finally {
            await net.destroy()
        }
    }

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

            expect(line('Network')).toMatch(
                /^Network {6}direct P2P (works|with teammates on other networks should work|will often fail)/
            )
            // On the testnet the connection to this machine itself goes over 127.0.0.1 and comes about
            expect(line('Same network')).toBe(
                'Same network a teammate on this same network can connect directly: a connection to the outside address of this network comes back in'
            )
            expect(lines.join('\n')).toContain('The network check joined the DHT for a moment')
        })
    })

    it('says the DHT cannot be reached when no node answers, though HyperDHT counts itself bootstrapped', async () => {
        // A port nobody answers on stands for a network that drops the DHT's UDP
        const silent = dgram.createSocket('udp4')
        await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve))
        try {
            await run(['doctor', '--network'], io({ HOPWIRE_DHT_BOOTSTRAP: `127.0.0.1:${silent.address().port}` }))
        } finally {
            silent.close()
        }

        expect(line('Network')).toContain('no DHT node answered from this network within 15 seconds')
        expect(line('Network')).toContain('On the Team plan both sides add --team --relay')
        expect(line('Same network')).toBe('Same network not tested: the DHT could not be reached')
    })

    it('says without --network that the same-network test was not run', async () => {
        await run(['doctor'], io())
        expect(line('Same network')).toContain('not checked')
    })

    describe('custom domains', () => {
        let controlPlane: FakeControlPlane
        const token = apiToken('ada')

        beforeEach(async () => {
            controlPlane = new FakeControlPlane()
            controlPlane.account(token, 'ada@example.com', ['my-app'])
            await writeAccount(home, { apiToken: token, controlPlaneUrl: new URL(await controlPlane.start()) }, null)
        })

        afterEach(async () => {
            await controlPlane.stop()
        })

        it('lists them with their status in words, only with --network', async () => {
            controlPlane.customDomains = [
                { host: 'api.example.com', subdomain: 'my-app', status: 'active' },
                { host: 'b.example.com', subdomain: 'my-app', status: 'pending_dns' },
                { host: 'c.example.com', subdomain: 'my-app', status: 'pending_certificate' },
                { host: 'd.example.com', subdomain: 'my-app', status: 'failed' },
                { host: 'e.example.com', subdomain: 'my-app', status: 'offline_plan' },
            ]

            await run(['doctor'], io())
            expect(lines.join('\n')).not.toContain('example.com')
            expect(controlPlane.requests).toHaveLength(0)

            await withDht(async (env) => run(['doctor', '--network'], io(env)))
            const at = lines.findIndex((entry) => entry.startsWith('Domains'))
            expect(lines.slice(at, at + 5)).toEqual([
                'Domains      api.example.com (active; my-app)',
                '             b.example.com (waiting for DNS; my-app)',
                '             c.example.com (waiting for certificate; my-app)',
                '             d.example.com (failed; my-app)',
                '             e.example.com (off (beyond plan); my-app)',
            ])
            expect(lines.join('\n')).toContain('asked the control plane')
            expect(lines.join('\n')).not.toContain(token)
        })

        it('prints no line without any', async () => {
            await withDht(async (env) => run(['doctor', '--network'], io(env)))
            expect(lines.some((entry) => entry.startsWith('Domains'))).toBe(false)
        })
    })

    it('takes no arguments', async () => {
        await expect(run(['doctor', 'now'], io())).rejects.toThrow(UsageError)
    })
})
