// Minimal typings for the parts of the Holepunch stack the CLI uses. The packages ship no types.

declare module 'hypercore' {
    export default class Hypercore<T = unknown> {
        readonly key: Buffer
        readonly discoveryKey: Buffer
        readonly length: number
        readonly writable: boolean
        ready(): Promise<void>
        append(block: T | T[]): Promise<{ length: number; byteLength: number }>
        /** Waits for the block when it is not stored locally; with `timeout` (ms) the wait is bounded and rejects. */
        get(index: number, options?: { timeout?: number }): Promise<T>
        /** Without waiting: resolves with null when the block is not stored locally. */
        get(index: number, options: { wait: false }): Promise<T | null>
        /** Whether the block is stored locally. */
        has(index: number): Promise<boolean>
        /** Removes the block from local storage; the log itself is unchanged. */
        clear(index: number): Promise<unknown>
        /** Keeps fetching the blocks of the range from peers; `end: -1` follows the core as it grows. */
        download(range?: { start?: number; end?: number }): { destroy(): void }
        /** Replicates this one core over an existing connection to a peer. */
        replicate(connection: import('hyperdht').NoiseStream): unknown
        /** Asks connected peers for a newer length. Resolves with true when the core grew. */
        update(options?: { wait?: boolean }): Promise<boolean>
        /** `append` fires whenever the core grew, through a local append or through replication. */
        on(event: 'append', listener: () => void): this
        off(event: 'append', listener: () => void): this
        /** `download` fires for every block that arrived from a peer, with its index and size in bytes. */
        on(event: 'download', listener: (index: number, byteLength: number) => void): this
        off(event: 'download', listener: (index: number, byteLength: number) => void): this
        close(): Promise<void>
    }
}

declare module 'corestore' {
    import type { Duplex } from 'node:stream'
    import type Hypercore from 'hypercore'

    type ValueEncoding = 'json' | 'utf-8' | 'binary'

    export default class Corestore {
        constructor(storage: string)
        ready(): Promise<void>
        get<T = unknown>(
            options: { name: string; valueEncoding?: ValueEncoding } | { key: Buffer; valueEncoding?: ValueEncoding }
        ): Hypercore<T>
        /** Replicates every open core over one stream: pass true/false to create it, or an existing connection. */
        replicate(isInitiatorOrStream: boolean | Duplex): Duplex
        close(): Promise<void>
    }
}

declare module 'hyperdht' {
    import type { EventEmitter } from 'node:events'

    /** Ed25519: 32 bytes of public key; the secret key is the 32 byte seed followed by the public key. */
    export interface KeyPair {
        publicKey: Buffer
        secretKey: Buffer
    }

    export interface BootstrapNode {
        host: string
        port: number
    }

    /** An end-to-end encrypted (Noise) stream to one peer. It is a streamx Duplex, not a Node stream. */
    export interface NoiseStream extends EventEmitter {
        readonly publicKey: Buffer
        readonly remotePublicKey: Buffer
        /** False when the stream wants the writer to wait for `drain`. */
        write(chunk: Uint8Array): boolean
        end(): void
        readonly destroyed: boolean
        destroy(error?: Error): void
        /**
         * Sends an encrypted datagram next to the stream; the peer gets it as a `message` event. Unordered and
         * unreliable, and dropped while the stream is not connected.
         */
        trySend(message: Uint8Array): void
    }

    export interface Server {
        /** Announces the key pair on the DHT and accepts connections to it. */
        listen(keyPair: KeyPair): Promise<void>
        close(): Promise<void>
    }

    export interface ServerOptions {
        /** Return true to refuse the peer; it never gets a connection. The server waits for a promise. */
        firewall?: (remotePublicKey: Buffer) => boolean | Promise<boolean>
    }

    export default class HyperDHT {
        /** Without `bootstrap` the node joins the public DHT. */
        constructor(options?: { bootstrap?: BootstrapNode[] })
        static keyPair(seed?: Buffer): KeyPair
        readonly destroyed: boolean
        /** False once the node learned that it can be reached from outside without hole punching. */
        readonly firewalled: boolean
        /** True when the network gave the node another outside port for every node it talked to. */
        readonly randomized: boolean
        /** Counters of the node; `requests.responses` stays 0 while no DHT node ever answered */
        readonly stats: { requests: { responses: number } }
        /** Resolves once the node joined the DHT and sampled how its network translates addresses. */
        fullyBootstrapped(): Promise<void>
        connect(
            remotePublicKey: Buffer,
            /** `localConnection: false` skips the LAN shortcut: the connection goes through the outside addresses */
            options?: { keyPair?: KeyPair; localConnection?: boolean }
        ): NoiseStream
        createServer(options: ServerOptions, onConnection: (stream: NoiseStream) => void): Server
        destroy(options?: { force?: boolean }): Promise<void>
    }
}

declare module 'hyperdht/testnet' {
    import type HyperDHT from 'hyperdht'
    import type { BootstrapNode } from 'hyperdht'

    /** A DHT of its own on 127.0.0.1; nodes that bootstrap from it never reach the public network. */
    export interface Testnet {
        nodes: HyperDHT[]
        bootstrap: BootstrapNode[]
        destroy(): Promise<void>
    }

    export default function createTestnet(size?: number): Promise<Testnet>
}

declare module 'hyperswarm' {
    import type { EventEmitter } from 'node:events'
    import type HyperDHT from 'hyperdht'
    import type { BootstrapNode, KeyPair, NoiseStream } from 'hyperdht'

    export interface SwarmOptions {
        keyPair?: KeyPair
        bootstrap?: BootstrapNode[]
        /** An existing DHT node to use; the swarm destroys it when it is destroyed. */
        dht?: HyperDHT
        /** Return true to refuse the peer, at once: the swarm does not wait for a promise, and bans whom it refused. */
        firewall?: (remotePublicKey: Buffer) => boolean
    }

    export default class Hyperswarm extends EventEmitter {
        constructor(options?: SwarmOptions)
        readonly connections: Set<NoiseStream>
        readonly destroyed: boolean
        readonly stats: { connects: { client: { attempted: number } } }
        join(topic: Buffer, options: { server: boolean; client: boolean }): { flushed(): Promise<void> }
        /** Resolves once the topics are announced or looked up and the peers found so far were tried. */
        flush(): Promise<boolean>
        destroy(): Promise<void>
        on(event: 'connection', listener: (connection: NoiseStream) => void): this
    }
}

declare module '@hyperswarm/secret-stream' {
    import type { Duplex } from 'node:stream'
    import type { KeyPair, NoiseStream } from 'hyperdht'

    /**
     * The Noise stream of the DHT path over any duplex (the relay of --relay): the same handshake and encryption.
     * The raw stream carries the bytes; when it has `send`/`trySend` and emits `message`, datagrams go over it too.
     */
    export interface SecretStream extends NoiseStream {
        /** Resolves with true once the handshake is complete, with false when the stream was destroyed before */
        readonly opened: Promise<boolean>
        /** Sends an empty message every `ms` while nothing else is sent, so an idle stream is not taken for dead */
        setKeepAlive(ms: number): void
    }

    const NoiseSecretStream: new (
        isInitiator: boolean,
        rawStream: Duplex,
        options?: { keyPair?: KeyPair }
    ) => SecretStream
    export default NoiseSecretStream
}
