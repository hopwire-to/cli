import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import { run } from '../src/cli.js'
import { HopwireError } from '../src/errors.js'
import { loadOrCreateConnectSecret, loadOrCreateIdentity } from '../src/identity.js'
import { ExchangeLog } from '../src/log.js'

function exchange(id: string): CapturedExchange {
    return {
        id,
        timestamp: 1,
        serviceName: 'api',
        source: 'local',
        request: { method: 'GET', path: `/${id}`, headers: [], bodyBase64: '', bodyTruncated: false },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
    }
}

describe('hopwire rotate', () => {
    let dir: string
    let lines: string[]

    const rotate = (): Promise<unknown> =>
        run(['rotate', '--data-dir', dir], { print: (line) => lines.push(line), env: {} })

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-rotate-test-'))
        lines = []
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('gives the data directory a new peer key and a new log key, and keeps the history', async () => {
        const before = (await loadOrCreateIdentity(dir)).publicKey.toString('hex')
        const secretBefore = await loadOrCreateConnectSecret(dir)
        const old = await ExchangeLog.open(path.join(dir, 'store'))
        const oldKey = old.key
        await old.append(exchange('one'))
        await old.append(exchange('two'))
        await old.close()

        expect(await rotate()).toBeNull()

        const after = (await loadOrCreateIdentity(dir)).publicKey.toString('hex')
        const secret = await loadOrCreateConnectSecret(dir)
        expect(secret).not.toBe(secretBefore)
        expect(after).not.toBe(before)
        expect((await stat(path.join(dir, 'identity.json'))).mode & 0o777).toBe(0o600)

        const log = await ExchangeLog.open(path.join(dir, 'store'))
        try {
            expect(log.key).not.toBe(oldKey)
            expect(log.length).toBe(2)
            expect([await log.get(0), await log.get(1)]).toEqual([exchange('one'), exchange('two')])

            expect(lines.slice(0, 3)).toEqual([
                `Rotated      the keys of ${dir}; the old ones no longer lead anywhere`,
                `Peer key     ${after}.${secret}`,
                `Traffic log  ${log.key} (2 exchanges)`,
            ])
        } finally {
            await log.close()
        }
        // Neither old key is printed, and nothing of the old log is left behind
        expect(lines.join('\n')).not.toContain(before)
        expect(lines.join('\n')).not.toContain(oldKey)
        expect(lines.join('\n')).not.toContain(secretBefore)
        expect((await readdir(dir)).sort()).toEqual(['connect-secret', 'identity.json', 'store'])
        expect(lines).toContain(
            '  What somebody already copied from the old log stays with them: change any credentials it held.'
        )
    })

    it('keeps the blocks a newer CLI wrote and counts only the exchanges', async () => {
        const messages = { kind: 'ws_messages', exchangeId: 'one', seq: 0, messages: [] }
        const old = await ExchangeLog.open(path.join(dir, 'store'))
        await old.append(exchange('one'))
        await old.appendBlock(messages)
        await old.append(exchange('two'))
        await old.close()

        expect(await rotate()).toBeNull()

        const log = await ExchangeLog.open(path.join(dir, 'store'))
        try {
            expect(log.length).toBe(3)
            expect([await log.block(0), await log.block(1), await log.block(2)]).toEqual([
                exchange('one'),
                messages,
                exchange('two'),
            ])
            expect(lines[2]).toBe(`Traffic log  ${log.key} (2 exchanges)`)
            // The messages still belong to their WebSocket
            expect((await log.wsMessages('one', 0)).blocks).toEqual([messages])
        } finally {
            await log.close()
        }
    })

    it('rotates again, and works on a data directory that holds nothing yet', async () => {
        await rotate()
        const first = lines[1]
        lines = []
        await rotate()

        expect(lines[1]).toMatch(/^Peer key {5}[0-9a-f]{64}\.[0-9a-f]{32}$/)
        expect(lines[1]).not.toBe(first)
        expect(lines[2]).toMatch(/^Traffic log {2}[0-9a-f]{64} \(0 exchanges\)$/)
    })

    it('changes nothing while a tunnel holds the data directory, and says to stop it', async () => {
        const before = (await loadOrCreateIdentity(dir)).publicKey.toString('hex')
        const held = await ExchangeLog.open(path.join(dir, 'store'))
        try {
            const failure = await rotate().catch((error: unknown) => error)

            expect(failure).toBeInstanceOf(HopwireError)
            expect((failure as Error).message).toContain('is in use by another tunnel')
            expect((await loadOrCreateIdentity(dir)).publicKey.toString('hex')).toBe(before)
            expect(lines).toEqual([])
        } finally {
            await held.close()
        }
    })

    it('takes no arguments', async () => {
        await expect(run(['rotate', 'now'], { print: () => {}, env: {} })).rejects.toThrow(
            'Too many arguments; the command is hopwire rotate'
        )
    })
})
