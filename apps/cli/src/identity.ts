import { createHash, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import { chmod, link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HopwireError } from './errors.js'

/**
 * An Ed25519 key pair in the layout HyperDHT and Hyperswarm take: 32 bytes of
 * public key, and a 64 byte secret key made of the seed followed by the
 * public key.
 */
export interface KeyPair {
    publicKey: Buffer
    secretKey: Buffer
}

const IDENTITY_FILE = 'identity.json'
const SEED_BYTES = 32
/** DER header of an Ed25519 private key in PKCS #8; the 32 byte seed follows it. */
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

/**
 * This machine's identity: the key pair in `identity.json` of the data
 * directory. It is created on first use and readable for its owner only.
 * Reading or creating it opens no network connection.
 */
export async function loadOrCreateIdentity(dataDir: string): Promise<KeyPair> {
    const file = path.join(dataDir, IDENTITY_FILE)

    const existing = await read(file)
    if (existing !== null) {
        return existing
    }

    // A data directory that has to be created holds key material and traffic: owner only
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const identity = keyPairFromSeed(randomBytes(SEED_BYTES))
    const content = JSON.stringify(
        { publicKey: identity.publicKey.toString('hex'), secretKey: identity.secretKey.toString('hex') },
        null,
        4
    )

    // Written next to its final place and then linked there: the file appears complete or not at all, and a
    // link never replaces an identity another process created in the meantime
    const draft = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(draft, `${content}\n`, { mode: 0o600, flag: 'wx' })
    try {
        await link(draft, file)
    } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') {
            const raced = await read(file)
            if (raced !== null) {
                return raced
            }
        }
        throw error
    } finally {
        await unlink(draft)
    }
    return identity
}

/**
 * Replaces the identity of the data directory with a new one, for `hopwire rotate`: the peer key of this machine
 * changes and the old one no longer answers. The file is written next to its place and renamed over it, so it is
 * the old identity or the new one, never half of either.
 */
export async function replaceIdentity(dataDir: string): Promise<KeyPair> {
    const file = path.join(dataDir, IDENTITY_FILE)
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const identity = keyPairFromSeed(randomBytes(SEED_BYTES))
    const content = JSON.stringify(
        { publicKey: identity.publicKey.toString('hex'), secretKey: identity.secretKey.toString('hex') },
        null,
        4
    )
    const draft = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(draft, `${content}\n`, { mode: 0o600, flag: 'wx' })
    try {
        await rename(draft, file)
    } catch (error) {
        await unlink(draft).catch(() => {})
        throw error
    }
    return identity
}

const CONNECT_SECRET_FILE = 'connect-secret'
const CONNECT_SECRET_BYTES = 16

/**
 * The secret of this machine's connect key (`<public-key>.<secret>`, spec decision 158): 16 random bytes as hex in
 * `connect-secret` of the data directory, next to the identity and like it readable for its owner only. Created on
 * first use, so the key `hopwire http --share` prints stays the same across restarts.
 */
export async function loadOrCreateConnectSecret(dataDir: string): Promise<string> {
    const file = path.join(dataDir, CONNECT_SECRET_FILE)
    const existing = await readSecret(file)
    if (existing !== null) {
        return existing
    }
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const secret = randomBytes(CONNECT_SECRET_BYTES).toString('hex')
    // Linked into place like the identity: complete or not at all, and never over a secret another process wrote
    const draft = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(draft, `${secret}\n`, { mode: 0o600, flag: 'wx' })
    try {
        await link(draft, file)
    } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') {
            const raced = await readSecret(file)
            if (raced !== null) {
                return raced
            }
        }
        throw error
    } finally {
        await unlink(draft)
    }
    return secret
}

/** A new connect secret for `hopwire rotate`, renamed over the old one. */
export async function replaceConnectSecret(dataDir: string): Promise<string> {
    const file = path.join(dataDir, CONNECT_SECRET_FILE)
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const secret = randomBytes(CONNECT_SECRET_BYTES).toString('hex')
    const draft = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(draft, `${secret}\n`, { mode: 0o600, flag: 'wx' })
    try {
        await rename(draft, file)
    } catch (error) {
        await unlink(draft).catch(() => {})
        throw error
    }
    return secret
}

async function readSecret(file: string): Promise<string | null> {
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
            return null
        }
        throw error
    }
    const secret = text.trim()
    if (!/^[0-9a-f]{32}$/.test(secret)) {
        throw new HopwireError(
            `The connect secret ${file} is damaged; move it away and run the command again to create a new one (the key teammates connect with changes).`
        )
    }
    await chmod(file, 0o600)
    return secret
}

/** The key pair that belongs to a seed. */
export function keyPairFromSeed(seed: Buffer): KeyPair {
    const privateKey = createPrivateKey({
        key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
        format: 'der',
        type: 'pkcs8',
    })
    // The last 32 bytes of the SubjectPublicKeyInfo are the raw public key
    const publicKey = Buffer.from(createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32))
    return { publicKey, secretKey: Buffer.concat([seed, publicKey]) }
}

/**
 * A second key pair that follows from the identity and a purpose. The sharer
 * announces its traffic log under such a key, because one DHT node cannot
 * listen twice on the same key and the identity key itself answers
 * `hopwire connect`.
 */
export function deriveKeyPair(identity: KeyPair, purpose: string): KeyPair {
    const seed = createHash('sha256')
        .update(`hopwire/${purpose}\n`)
        .update(identity.secretKey.subarray(0, SEED_BYTES))
        .digest()
    return keyPairFromSeed(seed)
}

async function read(file: string): Promise<KeyPair | null> {
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
            return null
        }
        throw error
    }

    const identity = parse(text)
    if (identity === null) {
        throw new HopwireError(
            `The identity file ${file} is damaged; move it away and run the command again to create a new identity (the peer key of this machine changes).`
        )
    }
    // Repairs a file that was copied or restored with wider permissions
    await chmod(file, 0o600)
    return identity
}

function parse(text: string): KeyPair | null {
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch {
        return null
    }
    if (
        typeof value !== 'object' ||
        value === null ||
        !('publicKey' in value) ||
        !('secretKey' in value) ||
        typeof value.publicKey !== 'string' ||
        typeof value.secretKey !== 'string' ||
        !/^[0-9a-f]{64}$/.test(value.publicKey) ||
        !/^[0-9a-f]{128}$/.test(value.secretKey)
    ) {
        return null
    }

    const secretKey = Buffer.from(value.secretKey, 'hex')
    const identity = keyPairFromSeed(secretKey.subarray(0, SEED_BYTES))
    // Both halves of the file have to describe the same key
    if (identity.publicKey.toString('hex') !== value.publicKey || !identity.secretKey.equals(secretKey)) {
        return null
    }
    return identity
}
