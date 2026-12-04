import { rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { formatConnectKey, isCapturedExchange } from '@hopwire/protocol'
import { storeError } from '../errors.js'
import { replaceConnectSecret, replaceIdentity } from '../identity.js'
import { ExchangeLog } from '../log.js'
import { rotateGuide } from '../output.js'

export interface RotateOptions {
    dataDir: string
    print: (line: string) => void
}

/**
 * `hopwire rotate`: new keys for a data directory, for when a key went to the wrong person. The traffic log is
 * copied, exchange by exchange, into a new log with a new key, and the identity is replaced, so neither the old log
 * key nor the old peer key leads anywhere afterwards. The history stays; what somebody already replicated from the
 * old log stays with them. No network connection is opened. A tunnel that runs on the directory holds its store,
 * and the command then says to stop it first.
 */
export async function rotate(options: RotateOptions): Promise<void> {
    const current = path.join(options.dataDir, 'store')
    const next = path.join(options.dataDir, 'store.rotating')
    const retired = path.join(options.dataDir, 'store.retired')

    // Opening the log takes the lock of the store: no tunnel runs on it while it is copied
    const old = await ExchangeLog.open(current).catch((error: unknown) => {
        throw storeError(error, options.dataDir)
    })
    let logKey: string
    let length: number
    try {
        // What an earlier rotation left behind when it was cut short
        await rm(next, { recursive: true, force: true })
        await rm(retired, { recursive: true, force: true })
        const copy = await ExchangeLog.open(next)
        try {
            // Block by block as stored: blocks a newer CLI wrote (WebSocket messages, spec decision 135) are kept,
            // only the exchanges are counted. A block that cannot be decoded is not carried over
            length = 0
            for (let index = 0; index < old.length; index++) {
                const block = await old.block(index)
                if (block === null || block === undefined) {
                    continue
                }
                await copy.appendBlock(block)
                if (isCapturedExchange(block)) {
                    length += 1
                }
            }
            logKey = copy.key
        } finally {
            await copy.close()
        }
    } catch (error) {
        await old.close().catch(() => {})
        await rm(next, { recursive: true, force: true }).catch(() => {})
        throw error
    }
    await old.close()

    // The old log leaves its place before the new one takes it; it is removed only once the new one is there
    await rename(current, retired)
    await rename(next, current)
    await rm(retired, { recursive: true, force: true })

    const identity = await replaceIdentity(options.dataDir)
    // The secret of the connect key goes with the identity: the old connect key leads nowhere either way
    const secret = await replaceConnectSecret(options.dataDir)

    options.print(`Rotated      the keys of ${options.dataDir}; the old ones no longer lead anywhere`)
    options.print(`Peer key     ${formatConnectKey(identity.publicKey.toString('hex'), secret)}`)
    options.print(`Traffic log  ${logKey} (${length} exchanges)`)
    for (const line of rotateGuide()) {
        options.print(line)
    }
}
