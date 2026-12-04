import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { writeAccount } from '../src/account.js'
import { run } from '../src/cli.js'
import { startConnect, type RunningConnect } from '../src/commands/connect.js'
import { startHttpTunnel, type RunningTunnel } from '../src/commands/http.js'
import { startUp } from '../src/commands/up.js'
import { startWatch, type RunningWatch } from '../src/commands/watch.js'
import { parseConfig } from '../src/config.js'
import { createControlPlaneClient } from '../src/control-plane-client.js'
import { HopwireError, UsageError } from '../src/errors.js'
import { loadOrCreateIdentity } from '../src/identity.js'
import { MODE_P2P_TEAM } from '../src/output.js'
import { FakeControlPlane, apiToken } from './control-plane.js'
import { close, createRecordingServer, listedExchanges, listen, type SeenRequest } from './helpers.js'

/**
 * Team-only sharing: A shares with --team, B is a member of the same organisation, C is one of another. The
 * control plane is a fake on 127.0.0.1 and the DHT a local testnet; nothing reaches the public network.
 */
describe('private mode for the team only (--team)', { timeout: 60_000 }, () => {
    const tokenA = apiToken('ada')
    const tokenB = apiToken('bob')
    const tokenC = apiToken('eve')
    let testnet: Testnet
    let controlPlane: FakeControlPlane
    let root: string
    let dirA: string
    let dirB: string
    let dirC: string
    let ui: string
    let service: http.Server
    let seen: SeenRequest[]
    let serviceUrl: string
    let linesA: string[]
    let linesB: string[]
    let linesC: string[]
    let running: Array<{ close(): Promise<void> }>

    const team = (token: string) => createControlPlaneClient({ url: new URL(controlPlane.url), apiToken: token })

    /** A: `hopwire http <port> --share --team` */
    async function share(token = tokenA): Promise<RunningTunnel> {
        const tunnel = await startHttpTunnel({
            port: Number(new URL(serviceUrl).port),
            listenPort: 0,
            inspectPort: 0,
            dataDir: dirA,
            serviceName: 'default',
            print: (line) => linesA.push(line),
            share: true,
            team: team(token),
            bootstrap: testnet.bootstrap,
            inspectorFiles: ui,
        })
        running.push(tunnel)
        return tunnel
    }

    /** `hopwire connect <peer-key> --port 0 [--team]` from the data directory of B or C */
    async function connect(peerKey: string | null, token: string | null, dataDir = dirB): Promise<RunningConnect> {
        const lines = dataDir === dirB ? linesB : linesC
        const connected = await startConnect({
            peerKey: peerKey ?? '',
            port: 0,
            service: null,
            dataDir,
            team: token === null ? undefined : team(token),
            print: (line) => lines.push(line),
            bootstrap: testnet.bootstrap,
        })
        running.push(connected)
        return connected
    }

    /** `hopwire watch <log-key> [--team]` from the data directory of B or C */
    async function watch(logKey: string, token: string | null, dataDir = dirB): Promise<RunningWatch> {
        const lines = dataDir === dirB ? linesB : linesC
        const watching = await startWatch({
            logKey,
            replayTarget: null,
            inspectPort: 0,
            dataDir,
            team: token === null ? undefined : team(token),
            print: (line) => lines.push(line),
            bootstrap: testnet.bootstrap,
            inspectorFiles: ui,
        })
        running.push(watching)
        return watching
    }

    const keyOf = async (dataDir: string): Promise<string> =>
        (await loadOrCreateIdentity(dataDir)).publicKey.toString('hex')

    beforeAll(async () => {
        testnet = await createTestnet(3)
    })

    afterAll(async () => {
        await testnet.destroy()
    })

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'hopwire-team-test-'))
        dirA = path.join(root, 'a')
        dirB = path.join(root, 'b')
        dirC = path.join(root, 'c')
        ui = path.join(root, 'ui')
        await mkdir(ui)
        await writeFile(path.join(ui, 'index.html'), '<!doctype html><title>Hopwire Inspector</title>')

        controlPlane = new FakeControlPlane()
        await controlPlane.start()
        const acme = { plan: 'team' as const, organisationName: 'Acme', organisationId: 'org-acme' }
        controlPlane.account(tokenA, 'ada@example.com', [], acme)
        controlPlane.account(tokenB, 'bob@example.com', [], acme)
        controlPlane.account(tokenC, 'eve@example.com', [], { plan: 'team', organisationName: 'Other' })

        const recording = createRecordingServer()
        service = recording.server
        seen = recording.seen
        serviceUrl = await listen(service)
        linesA = []
        linesB = []
        linesC = []
        running = []
    })

    afterEach(async () => {
        for (const instance of running.reverse()) {
            await instance.close()
        }
        await close(service)
        await controlPlane.stop()
        await rm(root, { recursive: true, force: true })
    })

    it('lets a member of the organisation connect and watch, and says who gets in', async () => {
        const a = await share()

        expect(linesA[0]).toBe(MODE_P2P_TEAM)
        expect(linesA.join('\n')).toContain(
            'Only machines of the members of Acme can read it or reach the service (one key now; the list follows the team).'
        )
        expect(linesA).toContain(`      hopwire connect ${a.peerKey} --port 4141 --team`)
        expect(linesA).toContain(`      hopwire watch ${a.logKey} --replay-target http://127.0.0.1:3000 --team`)
        // What the control plane got: the API token and the public key of the machine, nothing else
        expect(controlPlane.requests.map((request) => [request.path, request.body])).toEqual([
            ['/api/v1/team-keys', JSON.stringify({ peerKey: a.peerKey?.split('.')[0] })],
        ])

        const b = await connect(a.peerKey, tokenB)
        expect(linesB[0]).toBe(MODE_P2P_TEAM)
        expect(linesB).toContain(
            "Team         Acme: the peer is a machine of a member, and this machine's key is registered there"
        )
        expect((await fetch(`${b.url}/from-bob`)).status).toBe(200)
        expect(seen.map((request) => request.path)).toEqual(['/from-bob'])
        // The key B registered a moment ago made A ask for the list again
        expect(linesA).toContain('Team         2 keys of Acme are let in now')

        const watching = await watch(a.logKey, tokenB)
        expect(linesB).toContain("Team         Acme: this machine's key is registered there")
        expect((await listedExchanges(watching.inspectorUrl, 1)).map((record) => record.exchange.request.path)).toEqual(
            ['/from-bob']
        )
    })

    it('refuses a machine that is not registered by a member, with or without --team', async () => {
        const a = await share()

        // A member of another organisation: its control plane does not list the key of A
        await expect(connect(a.peerKey, tokenC, dirC)).rejects.toThrow(
            /No member of Other has registered the key .*shares with --team/
        )
        // Without --team the key of C is unknown to A
        await expect(connect(a.peerKey, null, dirC)).rejects.toThrow(
            /did not accept the connection.*If your teammate shares with --team, run this command with --team\./
        )
        await expect(watch(a.logKey, null, dirC)).rejects.toThrow(
            /or it shares with --team: then run this command with --team/
        )
        await expect(watch(a.logKey, tokenC, dirC)).rejects.toThrow(/shares with another team/)

        expect(seen).toHaveLength(0)
        expect(controlPlane.teamKeysOf('org-acme')).toEqual([a.peerKey?.split('.')[0]])
    })

    it('cuts a member off whose API token was revoked', async () => {
        const a = await share()
        const b = await connect(a.peerKey, tokenB)
        expect((await fetch(`${b.url}/before`)).status).toBe(200)

        controlPlane.revoked.add(tokenB)
        // The next fetch of the list: here a key that knocks, otherwise the clock within a minute
        await expect(connect(a.peerKey, null, dirC)).rejects.toThrow(HopwireError)

        await expect.poll(() => linesA).toContain('Team         one key of Acme is let in now')
        await expect(fetch(`${b.url}/after`)).rejects.toThrow()
        await expect.poll(() => linesB.join('\n')).toContain('did not accept the connection')
        expect(seen.map((request) => request.path)).toEqual(['/before'])
    })

    it('does not start for an organisation that is not on the Team plan', async () => {
        const solo = apiToken('solo')
        controlPlane.account(solo, 'solo@example.com', [], { plan: 'pro' })

        await expect(share(solo)).rejects.toThrow(/needs the Team plan.*\(team_plan_required\)/)
        expect(linesA).toEqual([])
        expect(controlPlane.peerKeys.size).toBe(0)
    })

    it('ends when the organisation leaves the Team plan while the tunnel runs', async () => {
        const a = await share()
        const b = await connect(a.peerKey, tokenB)
        expect((await fetch(`${b.url}/before`)).status).toBe(200)

        for (const account of controlPlane.accounts.values()) {
            if (account.organisationId === 'org-acme') {
                account.plan = 'pro'
            }
        }
        await expect(connect(a.peerKey, null, dirC)).rejects.toThrow(HopwireError)

        expect((await a.ended).message).toContain('(team_plan_required)')
        await expect(fetch(`${b.url}/after`)).rejects.toThrow()
    })

    it('shares every service of a hopwire.yaml with p2p.team', async () => {
        const config = parseConfig(
            `version: 1\ninspector: { port: 0 }\np2p: { share: true, team: true }\nservices:\n  api: { local: '${serviceUrl}' }\n`
        )
        expect(config.team).toBe(true)
        const up = await startUp({
            config,
            configFile: 'hopwire.yaml',
            dataDir: dirA,
            print: (line) => linesA.push(line),
            team: team(tokenA),
            bootstrap: testnet.bootstrap,
            inspectorFiles: ui,
            entryPort: 0,
        })
        running.push(up)

        expect(linesA).toContain(MODE_P2P_TEAM)
        const b = await connect(up.peerKey, tokenB)
        expect((await fetch(`${b.url}/up`)).status).toBe(200)
        await expect(connect(up.peerKey, null, dirC)).rejects.toThrow(/--team/)
    })

    describe('on the command line', () => {
        const io = (dataDir: string) => ({ print: () => {}, env: { HOPWIRE_HOME: dataDir } })

        it.each([
            ['--team without --share', ['http', '3000', '--team'], '--team only works together with --share'],
            [
                '--team with --allow',
                ['http', '3000', '--share', '--team', '--allow', 'a'.repeat(64)],
                '--team and --allow cannot be combined',
            ],
            ['--team on a command without it', ['up', '--team'], '--team is not an option of hopwire up'],
        ])('refuses %s', async (_name, argv, message) => {
            const failure = await run(argv, io(dirA)).catch((error: unknown) => error)
            expect(failure).toBeInstanceOf(UsageError)
            expect((failure as Error).message).toContain(message)
        })

        it.each([
            ['http', ['http', '3000', '--share', '--team', '--listen', '0', '--no-inspect']],
            ['connect', ['connect', 'a'.repeat(64), '--port', '0', '--team']],
            ['watch', ['watch', 'a'.repeat(64), '--inspect', '0', '--team']],
        ])('asks for a login before %s --team does anything', async (_name, argv) => {
            await expect(run(argv, io(dirA))).rejects.toThrow(
                '--team needs an account in an organisation on the Team plan: run hopwire login first.'
            )
            expect(controlPlane.requests).toHaveLength(0)
        })

        it('uses the account of hopwire login, which has to be the one of the file for hopwire up', async () => {
            const file = path.join(root, 'hopwire.yaml')
            const yaml = (controlPlaneUrl: string): string =>
                `version: 1\ninspector: { port: 0 }\ncontrolPlane: { url: '${controlPlaneUrl}' }\np2p: { share: true, team: true }\nservices:\n  api: { local: '${serviceUrl}' }\n`

            await writeFile(file, yaml(controlPlane.url))
            await expect(run(['up', '--config', file], io(dirA))).rejects.toThrow(
                /p2p\.team is true, which needs an account .* run hopwire login first/
            )

            await writeAccount(dirA, { apiToken: tokenA, controlPlaneUrl: new URL(controlPlane.url) })
            await writeFile(file, yaml('https://other.example'))
            await expect(run(['up', '--config', file], io(dirA))).rejects.toThrow(
                /controlPlane\.url is https:\/\/other\.example, but this machine is logged in at/
            )
            expect(controlPlane.requests).toHaveLength(0)

            // A solo account: the control plane says why, and nothing is shared
            controlPlane.accounts.get(tokenA)!.plan = 'pro'
            await writeFile(file, yaml(controlPlane.url))
            await expect(
                run(['up', '--config', file], {
                    ...io(dirA),
                    env: { HOPWIRE_HOME: dirA, HOPWIRE_DHT_BOOTSTRAP: bootstrapOf(testnet) },
                })
            ).rejects.toThrow('(team_plan_required)')
            expect(controlPlane.requests.map((request) => request.path)).toEqual(['/api/v1/team-keys'])
            expect(JSON.parse(controlPlane.requests[0]?.body ?? '{}')).toEqual({ peerKey: await keyOf(dirA) })
        })
    })
})

function bootstrapOf(testnet: Testnet): string {
    return testnet.bootstrap.map((node) => `${node.host}:${node.port}`).join(',')
}
