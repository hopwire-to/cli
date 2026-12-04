import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import HyperDHT from 'hyperdht'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HopwireError } from '../src/errors.js'
import {
    deriveKeyPair,
    keyPairFromSeed,
    loadOrCreateConnectSecret,
    loadOrCreateIdentity,
    replaceConnectSecret,
} from '../src/identity.js'

describe('identity', () => {
    let dir: string

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-identity-test-'))
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('is created on first use and read back afterwards', async () => {
        const created = await loadOrCreateIdentity(dir)
        const again = await loadOrCreateIdentity(dir)

        expect(created.publicKey).toHaveLength(32)
        expect(created.secretKey).toHaveLength(64)
        expect(again.publicKey.equals(created.publicKey)).toBe(true)
        expect(again.secretKey.equals(created.secretKey)).toBe(true)
        expect(await readdir(dir)).toEqual(['identity.json'])

        const stored = JSON.parse(await readFile(path.join(dir, 'identity.json'), 'utf8')) as Record<string, string>
        expect(stored).toEqual({
            publicKey: created.publicKey.toString('hex'),
            secretKey: created.secretKey.toString('hex'),
        })
    })

    it('differs between data directories', async () => {
        const one = await loadOrCreateIdentity(path.join(dir, 'one'))
        const two = await loadOrCreateIdentity(path.join(dir, 'two'))

        expect(one.publicKey.equals(two.publicKey)).toBe(false)
    })

    it('gives several starts at the same moment the same identity', async () => {
        const all = await Promise.all(Array.from({ length: 8 }, () => loadOrCreateIdentity(path.join(dir, 'new'))))

        expect(new Set(all.map((identity) => identity.publicKey.toString('hex'))).size).toBe(1)
    })

    it.skipIf(process.platform === 'win32')('is readable for its owner only', async () => {
        const mode = async (target: string): Promise<number> => (await stat(target)).mode & 0o777

        await loadOrCreateIdentity(path.join(dir, 'home'))
        expect(await mode(path.join(dir, 'home', 'identity.json'))).toBe(0o600)
        // A data directory that had to be created is closed to others as well
        expect(await mode(path.join(dir, 'home'))).toBe(0o700)

        // A file that was copied or restored with wider permissions is closed again on the next use
        await chmod(path.join(dir, 'home', 'identity.json'), 0o644)
        await loadOrCreateIdentity(path.join(dir, 'home'))
        expect(await mode(path.join(dir, 'home', 'identity.json'))).toBe(0o600)
    })

    it('is the key pair HyperDHT derives from the same seed', () => {
        const seed = Buffer.alloc(32, 7)
        const expected = HyperDHT.keyPair(seed)

        const identity = keyPairFromSeed(seed)

        expect(identity.publicKey.equals(expected.publicKey)).toBe(true)
        expect(identity.secretKey.equals(expected.secretKey)).toBe(true)
    })

    it('derives a second key pair per purpose that is stable and differs from the identity', () => {
        const identity = keyPairFromSeed(Buffer.alloc(32, 7))

        const replication = deriveKeyPair(identity, 'replication')

        expect(replication.publicKey.equals(identity.publicKey)).toBe(false)
        expect(replication.publicKey.equals(deriveKeyPair(identity, 'replication').publicKey)).toBe(true)
        expect(replication.publicKey.equals(deriveKeyPair(identity, 'other').publicKey)).toBe(false)
        expect(replication.secretKey.subarray(32).equals(replication.publicKey)).toBe(true)
    })

    it.each([
        ['text that is not JSON', 'not json'],
        ['a missing secret key', JSON.stringify({ publicKey: 'a'.repeat(64) })],
        ['keys of the wrong length', JSON.stringify({ publicKey: 'ab', secretKey: 'cd' })],
        [
            'a public key that does not belong to the secret key',
            JSON.stringify({
                publicKey: 'a'.repeat(64),
                secretKey: keyPairFromSeed(Buffer.alloc(32, 1)).secretKey.toString('hex'),
            }),
        ],
    ])('refuses %s instead of replacing the file', async (_label, content) => {
        const file = path.join(dir, 'identity.json')
        await writeFile(file, content)

        const loading = loadOrCreateIdentity(dir)

        await expect(loading).rejects.toBeInstanceOf(HopwireError)
        await expect(loading).rejects.toThrow(`The identity file ${file} is damaged`)
        expect(await readFile(file, 'utf8')).toBe(content)
    })
})

describe('connect secret', () => {
    let dir: string

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-connect-secret-test-'))
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('is 16 random bytes as hex, stored for its owner only and the same on every start', async () => {
        const created = await loadOrCreateConnectSecret(dir)
        expect(created).toMatch(/^[0-9a-f]{32}$/)
        expect(await loadOrCreateConnectSecret(dir)).toBe(created)
        expect(await readFile(path.join(dir, 'connect-secret'), 'utf8')).toBe(`${created}\n`)
        if (process.platform !== 'win32') {
            expect((await stat(path.join(dir, 'connect-secret'))).mode & 0o777).toBe(0o600)
        }
        expect(await readdir(dir)).toEqual(['connect-secret'])
    })

    it('differs between data directories and gives several starts at the same moment the same secret', async () => {
        const other = await mkdtemp(path.join(os.tmpdir(), 'hopwire-connect-secret-test-'))
        try {
            const secrets = await Promise.all(Array.from({ length: 8 }, () => loadOrCreateConnectSecret(dir)))
            expect(new Set(secrets).size).toBe(1)
            expect(await loadOrCreateConnectSecret(other)).not.toBe(secrets[0])
        } finally {
            await rm(other, { recursive: true, force: true })
        }
    })

    it('is replaced by a new one on rotation', async () => {
        const before = await loadOrCreateConnectSecret(dir)
        const after = await replaceConnectSecret(dir)
        expect(after).not.toBe(before)
        expect(await loadOrCreateConnectSecret(dir)).toBe(after)
    })

    it('refuses a damaged file instead of replacing it', async () => {
        await writeFile(path.join(dir, 'connect-secret'), 'not a secret\n')
        await expect(loadOrCreateConnectSecret(dir)).rejects.toBeInstanceOf(HopwireError)
    })
})
